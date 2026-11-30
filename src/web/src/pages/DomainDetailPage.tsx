import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'

import { ComplianceBar } from '@/components/data/ComplianceBar'
import { ComplianceSplitBar } from '@/components/data/ComplianceSplitBar'
import { MiniMeter } from '@/components/data/MiniMeter'
import { PolicyBadge } from '@/components/data/PolicyBadge'
import { SegmentBar } from '@/components/data/SegmentBar'
import { SortHeader, type SortDir } from '@/components/data/SortHeader'
import { StatCard } from '@/components/data/StatCard'
import { TrendChart } from '@/components/data/TrendChart'
import { DaysSelector } from '@/components/DaysSelector'
import { Notice } from '@/components/Notice'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardHeader } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Icon, type IconName } from '@/components/ui/icon'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  ENFORCEMENT_STATUS_META,
  isAttributableSource,
  parseAnalyticsDays,
  resolveEnforcementStatus,
  UNATTRIBUTED_SOURCE_LABEL,
  type AnalyticsDays,
  type DomainDrilldown,
  type DomainSourceAnalytics,
  type DnsDmarcRecord,
  type DrilldownDomain,
  type DrilldownTotals,
  type EnforcementGuidance,
  type EnforcementRecordChange,
  type EvaluatedCombo,
  type MtaStsLiveMx,
  type MtaStsReadiness,
  type MtaStsState,
  type RecordComparison,
  type RecordInspection,
  type SourceDetail,
  type ReportNotes,
  type TlsRptRecord,
  type TlsRptSummary,
  type ValueCount,
} from '@/lib/analytics'
import { ApiError, fetchJson } from '@/lib/api'
import { useAuth } from '@/lib/auth-context'
import { isAdmin, isStaff } from '@/lib/authz'
import { describeSegments } from '@/lib/bars'
import { describeAlignmentCarrier, dispositionBreakdown } from '@/lib/domain-health'
import { enforcementEvidenceLine } from '@/lib/enforcement'
import type {
  Domain,
  MtaStsPolicyApplyOutcome,
  MtaStsPolicyBulkApplyResponse,
  MtaStsPolicyMode,
  MtaStsPolicyResponse,
} from '@/lib/entities'
import { formatCompact, formatFullDate, formatPercent, formatRelativeOrDate, formatShortDate } from '@/lib/format'
import { NOTE_SEVERITY_BADGE, noteCountLabel, reportNotesSummary } from '@/lib/report-notes'
import { useHostnames } from '@/lib/use-hostnames'
import { loadErrorMessage, useLoader } from '@/lib/use-loader'
import { usePageTitle } from '@/lib/use-page-title'
import { cn } from '@/lib/utils'

// --- Sources table sorting (same interaction pattern as DomainsPage) ---

type SourceSortKey =
  | 'ip'
  | 'messages'
  | 'failed'
  | 'compliance'
  | 'dkim'
  | 'spf'
  | 'reporters'
  | 'lastSeen'

/** Direction applied when a column first becomes the active sort. */
const defaultSortDir: Record<SourceSortKey, SortDir> = {
  ip: 'asc',
  messages: 'desc',
  failed: 'desc',
  compliance: 'asc',
  dkim: 'asc',
  spf: 'asc',
  reporters: 'desc',
  lastSeen: 'desc',
}

const compareIps = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true })

function compareSources(
  a: DomainSourceAnalytics,
  b: DomainSourceAnalytics,
  key: SourceSortKey,
  dir: SortDir,
): number {
  const flip = dir === 'asc' ? 1 : -1
  let cmp = 0
  switch (key) {
    case 'ip':
      cmp = compareIps(a.sourceIp, b.sourceIp)
      break
    case 'messages':
      cmp = a.messages - b.messages
      break
    case 'failed':
      cmp = a.failedMessages - b.failedMessages
      break
    case 'compliance':
      cmp = a.complianceRate - b.complianceRate
      break
    case 'dkim':
      cmp = a.dkimPassRate - b.dkimPassRate
      break
    case 'spf':
      cmp = a.spfPassRate - b.spfPassRate
      break
    case 'reporters':
      cmp = a.reporters - b.reporters
      break
    case 'lastSeen':
      cmp = Date.parse(a.lastSeenUtc) - Date.parse(b.lastSeenUtc)
      break
  }
  if (cmp !== 0) return cmp * flip

  // Stable tie-breakers mirroring the server's worst-first ordering.
  if (a.failedMessages !== b.failedMessages) return b.failedMessages - a.failedMessages
  if (a.messages !== b.messages) return b.messages - a.messages
  return compareIps(a.sourceIp, b.sourceIp)
}

// --- Small presentational helpers ---

/** Maps a pass/fail trend series onto the shared TrendChart datum shape. */
function trendData(trend: DomainDrilldown['trend']) {
  return trend.map((point) => ({
    label: formatShortDate(point.date),
    pass: point.compliant,
    fail: point.failed,
  }))
}

type StatusTone = 'ok' | 'warn' | 'danger' | 'neutral'

const TONE_DOT: Record<StatusTone, string> = {
  ok: 'var(--status-ok-dot)',
  warn: 'var(--status-warn-dot)',
  danger: 'var(--status-danger-dot)',
  neutral: 'var(--status-neutral-dot)',
}

const TONE_ICON: Record<StatusTone, IconName> = {
  ok: 'circle-check',
  warn: 'triangle-alert',
  danger: 'circle-alert',
  neutral: 'info',
}

function PanelSectionTitle({ children }: { children: ReactNode }) {
  return (
    <h4 className="text-xs font-semibold uppercase tracking-wide text-secondary">{children}</h4>
  )
}

/** Colors a raw DKIM/SPF verdict: pass ok, hard failures danger, soft results warn. */
function resultTone(result: string): string {
  const value = result.toLowerCase()
  if (value === 'pass') return 'text-(--status-ok-fg)'
  if (value === 'fail' || value === 'permerror' || value === 'temperror')
    return 'text-(--status-danger-fg)'
  return 'text-(--status-warn-fg)'
}

function EvaluatedChip({ combo }: { combo: EvaluatedCombo }) {
  const compliant = combo.dkim === 'pass' || combo.spf === 'pass'
  const tone = (result: 'pass' | 'fail') =>
    result === 'pass' ? 'text-(--status-ok-fg)' : 'text-(--status-danger-fg)'
  return (
    <div className="flex items-center gap-2 rounded-md border border-border bg-surface-card px-3 py-1.5 text-xs">
      <span className="text-secondary">
        DKIM <span className={cn('font-semibold uppercase', tone(combo.dkim))}>{combo.dkim}</span>
      </span>
      <span aria-hidden className="text-faint">
        /
      </span>
      <span className="text-secondary">
        SPF <span className={cn('font-semibold uppercase', tone(combo.spf))}>{combo.spf}</span>
      </span>
      <span className="font-semibold tabular-nums text-body">{formatCompact(combo.messages)} msgs</span>
      <Badge variant={compliant ? 'success' : 'danger'}>{compliant ? 'compliant' : 'failed'}</Badge>
    </div>
  )
}

/**
 * `<>` is not a missing value and not a rendering artifact: it is the RFC 5321 null
 * reverse-path, which a reporter sends when the source's envelope sender was empty —
 * what bounces, delivery status notifications and auto-replies use. Rendered raw it is
 * a glyph nobody outside SMTP recognises (#196).
 *
 * It is deliberately not labelled "none" or "empty", which is what the issue asked for:
 * that is the *other* case, the reporter not sending the element at all, and those rows
 * are dropped from this list upstream. Collapsing the two would say a source sent no
 * envelope sender when what it actually sent was a bounce.
 */
const NULL_REVERSE_PATH = '<>'
const NULL_REVERSE_PATH_HINT =
  'Empty envelope sender (RFC 5321 null reverse-path) — bounces, delivery status notifications and auto-replies'

/**
 * `nullSender` is opt-in per list rather than applied to every value, because the null
 * reverse-path is a property of the SMTP envelope. This same component also renders
 * header-from, where `<>` is not a null sender but a malformed `From:` — labelling it
 * would assert the source sent bounces on the evidence of a broken reporter.
 */
export function ValueList({
  items,
  emptyText,
  nullSender = false,
}: {
  items: ValueCount[]
  emptyText: string
  nullSender?: boolean
}) {
  if (items.length === 0) {
    return <p className="mt-2 text-sm text-secondary">{emptyText}</p>
  }
  return (
    <ul className="mt-2 space-y-1.5">
      {items.map((item) => (
        <li key={item.value} className="flex items-baseline justify-between gap-3">
          {nullSender && item.value.trim() === NULL_REVERSE_PATH ? (
            <span className="min-w-0 break-all text-xs text-body" title={NULL_REVERSE_PATH_HINT}>
              null sender <span className="font-mono text-secondary">{NULL_REVERSE_PATH}</span>
            </span>
          ) : (
            <span className="min-w-0 break-all font-mono text-xs text-body">{item.value}</span>
          )}
          <span className="text-xs tabular-nums text-secondary">{formatCompact(item.messages)}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * The record to publish for the recommended step, ready to paste into a zone.
 *
 * Shown only when the server built one — which it does from the domain's own live
 * record and nothing else. A failed lookup, a record it cannot rewrite safely, a
 * policy inherited from the organisational domain, or a step that moves no policy
 * tag all arrive here as null. The first three say so; the last renders nothing,
 * because there is no step to explain away. A guessed record is the one output
 * worse than no suggestion: it is pasted, it is wrong, and nothing bounces.
 */
export function EnforcementStepRecord({
  change,
  unavailable,
}: {
  change: EnforcementRecordChange | null
  unavailable: boolean
}) {
  if (!change) {
    return unavailable ? (
      <p className="mt-2.5 border-t border-[color-mix(in_srgb,currentColor_12%,transparent)] pt-2 text-xs leading-relaxed text-secondary">
        No record to copy for this step: the DNS lookup failed, this domain publishes no DMARC
        record of its own that can be edited safely, or its policy is inherited from a parent
        domain. See record inspection below for what is published.
      </p>
    ) : null
  }

  return (
    <div className="mt-2.5 border-t border-[color-mix(in_srgb,currentColor_12%,transparent)] pt-2.5">
      <div className="grid grid-cols-[3.5rem_minmax(0,1fr)] items-baseline gap-x-2 gap-y-1 text-xs">
        <span className="text-secondary">Host</span>
        <span className="break-all font-mono text-body">{change.host}</span>

        <span className="text-secondary">Now</span>
        <span className="break-all font-mono text-secondary">{change.current}</span>

        <span className="text-secondary">Publish</span>
        <span className="flex min-w-0 items-start gap-1">
          <span className="min-w-0 break-all font-mono font-semibold text-body">
            {change.recommended}
          </span>
          <CopyButton value={change.recommended} label="the record to publish" />
        </span>
      </div>
      <p className="mt-1.5 text-xs text-secondary">
        Changes {listTags(change.changedTags)}. Everything else stays as published.
      </p>
      {change.notes.length > 0 ? (
        <ul className="mt-1.5 space-y-1">
          {change.notes.map((note) => (
            <li key={note} className="text-xs leading-relaxed text-secondary">
              {note}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/** "p=", or "p= and t=", or "p=, t= and pct=" — the tags a step touches, read aloud. */
function listTags(tags: string[]): string {
  const named = tags.map((tag) => `${tag}=`)
  if (named.length <= 1) return named.join('') || 'nothing'
  return `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`
}

// --- Path to enforcement checklist (derived from real signals) ---

type EnforcementCheck = {
  tone: StatusTone
  title: string
  detail: string
}

function buildEnforcementChecks(
  domain: DrilldownDomain,
  totals: DrilldownTotals,
): EnforcementCheck[] {
  // Null when DNS publishes no usable DMARC record. Don't collapse it to 'none' —
  // that reads as "this domain publishes p=none", which is a different claim.
  const policy = domain.publishedPolicy
  const atQuarantine = policy === 'quarantine' || policy === 'reject'
  // Set when the policy is the organisational domain's, because this domain publishes no
  // record. Saying "DNS publishes p=reject" here would name the wrong domain.
  const inheritedFrom = domain.policyInheritedFrom
  return [
    {
      tone: totals.reports > 0 ? 'ok' : 'danger',
      title: totals.reports > 0 ? 'Receiving DMARC reports' : 'No DMARC reports yet',
      detail:
        totals.reports > 0
          ? `${formatCompact(totals.reports)} reports · ${formatCompact(totals.messages)} messages`
          : 'Aggregate reports are not arriving for this domain',
    },
    {
      tone: totals.dkimPassRate >= 0.95 ? 'ok' : 'warn',
      title: totals.dkimPassRate >= 0.95 ? 'DKIM aligned' : 'DKIM alignment gaps',
      detail: `${formatPercent(totals.dkimPassRate)} of mail passes DKIM`,
    },
    {
      tone: totals.spfPassRate >= 0.95 ? 'ok' : 'warn',
      title: totals.spfPassRate >= 0.95 ? 'SPF aligned' : 'SPF alignment gaps',
      detail: `${formatPercent(totals.spfPassRate)} of mail passes SPF`,
    },
    {
      tone: atQuarantine ? 'ok' : 'warn',
      title: policy === null
        ? 'No DMARC record published'
        : atQuarantine
          ? 'Policy at quarantine or stronger'
          : 'Policy still monitoring',
      detail: policy === null
        ? 'No DMARC record found for this domain or any parent domain'
        : inheritedFrom
          ? `Inherits p=${policy} from ${inheritedFrom} — this domain publishes no record of its own`
          : `DNS publishes p=${policy}`,
    },
    {
      tone: policy === 'reject' ? 'ok' : 'neutral',
      title: policy === 'reject' ? 'Full enforcement reached' : 'Not yet at p=reject',
      detail:
        policy === 'reject'
          ? 'DMARC is enforcing at reject'
          : 'Reject blocks spoofed mail outright',
    },
  ]
}

/** Short SPF/DKIM alignment + rollout summary, or null when unknown. */
function alignmentSummary(domain: DrilldownDomain): string | null {
  const parts: string[] = []
  if (domain.spfAlignment) parts.push(`SPF ${domain.spfAlignment}`)
  if (domain.dkimAlignment) parts.push(`DKIM ${domain.dkimAlignment}`)
  if (domain.publishedPct != null && domain.publishedPct < 100) {
    parts.push(`${domain.publishedPct}% rollout`)
  }
  return parts.length ? parts.join(' · ') : null
}

// --- Record inspection (live DNS vs observed policy) ---

const LOOKUP_STATUS_META: Record<
  RecordInspection['dmarc']['status'],
  { label: string; badge: 'success' | 'danger' | 'warning' }
> = {
  found: { label: 'Published', badge: 'success' },
  missing: { label: 'Missing', badge: 'danger' },
  lookup_failed: { label: 'Lookup failed', badge: 'warning' },
  // DMARC only — no record of its own, but an ancestor's policy applies (the tree
  // walk in DmarcPolicyResolver). Distinct from 'missing': the domain isn't
  // unprotected, so this isn't a danger badge.
  inherited: { label: 'Inherited', badge: 'warning' },
}

/**
 * One live DNS record: status badge, the raw string, and any findings. Takes
 * the resolved status meta rather than a status, because each record type
 * grades its own statuses — a missing DMARC record is a danger, a missing
 * _smtp._tls record is just a domain that hasn't opted in.
 */
function RecordBlock({
  title,
  statusMeta,
  raw,
  meta,
  issues,
}: {
  title: string
  statusMeta: { label: string; badge: 'success' | 'danger' | 'warning' | 'neutral' }
  raw: string | null
  meta?: string | null
  issues: string[]
}) {
  return (
    <div>
      {/* Wraps and breaks: meta can carry DNS-controlled values (a TLS-RPT rua
          can be one long unbroken URI), and a flex item defaults to min-width
          auto, which would push the whole card past the viewport. */}
      <div className="flex flex-wrap items-center gap-2">
        <PanelSectionTitle>{title}</PanelSectionTitle>
        <Badge variant={statusMeta.badge}>{statusMeta.label}</Badge>
        {meta ? <span className="min-w-0 break-all font-mono text-xs text-secondary">{meta}</span> : null}
      </div>
      {raw ? (
        <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-border bg-surface-sunken px-3 py-2 font-mono text-xs leading-relaxed text-body">
          {raw}
        </pre>
      ) : null}
      {issues.length > 0 ? (
        <ul className="mt-2 space-y-1">
          {issues.map((issue) => (
            <li key={issue} className="flex items-start gap-1.5 text-xs text-(--status-warn-fg)">
              <Icon name="triangle-alert" size={13} className="mt-px shrink-0" />
              {issue}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/**
 * Live DNS DMARC/SPF records vs the policy reporters observed. Fetched
 * separately from the analytics payload because the server does real DNS
 * lookups — a slow resolver must never block the drill-down render.
 */
export function RecordInspectionCard({
  domainId,
  onRechecked,
}: {
  domainId: string
  /**
   * Called after a successful recheck. The page's header and enforcement card read the
   * same DMARC record, and without a reload they would keep the answer the recheck just
   * replaced — the card saying "published" above a header saying "no record".
   */
  onRechecked?: () => void
}) {
  const { user } = useAuth()
  const staff = isStaff(user)
  const loader = useLoader(
    useCallback(
      () => fetchJson<RecordInspection>(`/api/v1/analytics/domains/${domainId}/records`),
      [domainId],
    ),
  )
  // A recheck's answer is held here rather than written into the loader: setData keeps
  // the loader's error, so a recheck after a failed first load would be discarded and
  // the error left on screen. Tagged with its domain and dropped when the route moves
  // on, so it never outlives the domain it describes or masks a later load.
  const [rechecked, setRechecked] = useState<RecordInspection | null>(null)
  if (rechecked !== null && rechecked.domainId !== domainId) {
    setRechecked(null)
  }
  const recheckedHere = rechecked?.domainId === domainId ? rechecked : null
  const inspection = recheckedHere ?? loader.data ?? null
  const busy = loader.loading
  const [rechecking, setRechecking] = useState(false)
  // Tagged with the domain it is about, as in TransportSecurityCard: this card is not
  // remounted when the route moves to another domain, and a late answer for the old one
  // must not land on the new one.
  const [recheckError, setRecheckError] = useState<{ domainId: string; message: string } | null>(
    null,
  )
  const error =
    (recheckError?.domainId === domainId ? recheckError.message : null) ??
    (recheckedHere ? null : loadErrorMessage(loader.error, 'Failed to inspect records'))

  const recheck = useCallback(async () => {
    setRechecking(true)
    setRecheckError(null)
    try {
      const payload = await fetchJson<RecordInspection>(
        `/api/v1/analytics/domains/${domainId}/records/recheck`,
        { method: 'POST' },
      )
      setRechecked(payload)
      onRechecked?.()
    } catch (failure) {
      setRecheckError({
        domainId,
        message: failure instanceof Error ? failure.message : 'Recheck failed',
      })
    } finally {
      setRechecking(false)
    }
  }, [domainId, onRechecked])

  // Only 'differs' counts. A tag DNS never published has nothing to disagree with,
  // and a tag the reporter omitted says nothing about the record either.
  const mismatches = inspection?.comparison.filter((c) => c.status === 'differs') ?? []
  // inherited / not_reported carry an explanation; render it as visible text.
  const annotations = inspection?.comparison.filter((c) => c.note) ?? []

  return (
    <Card pad>
      <div className="flex items-start justify-between gap-3">
        <CardHeader
          title="Record inspection"
          description="The DMARC and SPF records published in DNS right now, checked against what reporters observed"
        />
        {staff ? (
          <Button variant="outline" size="sm" onClick={() => void recheck()} disabled={rechecking || busy}>
            {rechecking ? (
              <Icon name="loader-circle" size={14} className="animate-spin" />
            ) : (
              <Icon name="refresh-cw" size={14} />
            )}
            Recheck now
          </Button>
        ) : null}
      </div>
      {busy ? (
        <div className="flex items-center gap-2 py-4 text-sm text-secondary">
          <Icon name="loader-circle" size={16} className="animate-spin" />
          Looking up live DNS records…
        </div>
      ) : error ? (
        <p className="rounded-md border border-(--status-danger-bg) bg-(--status-danger-bg) px-3 py-2 text-sm text-(--status-danger-fg)">
          {error}
        </p>
      ) : inspection ? (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          <RecordBlock
            title="DMARC (live DNS)"
            statusMeta={LOOKUP_STATUS_META[inspection.dmarc.status]}
            raw={inspection.dmarc.raw}
            meta={describeRfc9989Tags(inspection.dmarc)}
            issues={inspection.dmarc.issues}
          />
          <RecordBlock
            title="SPF (live DNS)"
            statusMeta={LOOKUP_STATUS_META[inspection.spf.status]}
            raw={inspection.spf.raw}
            meta={
              inspection.spf.status === 'found'
                ? `${inspection.spf.lookupMechanisms}/10 lookups${inspection.spf.allQualifier ? ` · ${inspection.spf.allQualifier}all` : ''}`
                : null
            }
            issues={inspection.spf.issues}
          />
          {inspection.externalDestinations.length > 0 ? (
            <div className="lg:col-span-2">
              <PanelSectionTitle>External report destinations</PanelSectionTitle>
              <ul className="mt-2 space-y-1.5">
                {inspection.externalDestinations.map((dest) => (
                  <li
                    key={dest.destination}
                    className={cn(
                      'flex items-start gap-1.5 text-xs leading-relaxed',
                      dest.status === 'not_authorized'
                        ? 'text-(--status-danger-fg)'
                        : dest.status === 'lookup_failed'
                          ? 'text-(--status-warn-fg)'
                          : 'text-secondary',
                    )}
                  >
                    <Icon
                      name={dest.status === 'authorized' ? 'circle-check' : 'triangle-alert'}
                      size={13}
                      className="mt-px shrink-0"
                    />
                    <span>
                      <span className="font-mono font-semibold">{dest.destination}</span>: {dest.detail}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {inspection.observed && inspection.comparison.length > 0 ? (
            <div className="lg:col-span-2">
              <div className="flex items-center gap-2">
                <PanelSectionTitle>Published vs observed</PanelSectionTitle>
                {mismatches.length === 0 ? (
                  <Badge variant="success">in sync</Badge>
                ) : (
                  <Badge variant="warning">
                    {mismatches.length} difference{mismatches.length === 1 ? '' : 's'}
                  </Badge>
                )}
                <span className="text-xs text-secondary">
                  observed by {inspection.observed.reportedBy} · {formatRelativeOrDate(inspection.observed.asOfUtc)}
                  {/* Which RFC the reporter follows decides which tags it can echo: no pct
                      from RFC 9990, no t from RFC 7489. Said here so the chips below read right. */}
                  {inspection.observed.reportFormat === 'rfc9990'
                    ? ' · RFC 9990 report'
                    : inspection.observed.reportFormat === 'rfc7489'
                      ? ' · RFC 7489 report'
                      : ''}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                {inspection.comparison.map((row) => {
                  const differs = row.status === 'differs'
                  return (
                    <div
                      key={row.field}
                      className={cn(
                        'flex items-center gap-2 rounded-md border px-3 py-1.5 font-mono text-xs',
                        differs
                          ? 'border-(--status-warn-bg) bg-(--status-warn-bg) text-(--status-warn-fg)'
                          : 'border-border bg-surface-card text-secondary',
                      )}
                      aria-label={describeComparison(row)}
                    >
                      <span className="font-semibold">{row.field}=</span>
                      {row.status === 'inherited' ? (
                        // sp inherits p; np inherits sp, or p when there is no sp. The note
                        // below names which, so the chip only says it is derived.
                        <span className="font-sans italic opacity-70">
                          {row.field === 'sp' ? 'inherits p' : 'inherited'}
                        </span>
                      ) : (
                        <>
                          <span>{row.published ?? '—'}</span>
                          {differs ? (
                            <>
                              <Icon name="arrow-right" size={12} aria-hidden />
                              <span>observed {row.observed ?? '—'}</span>
                            </>
                          ) : null}
                          {row.status === 'not_reported' ? (
                            <span className="font-sans italic opacity-70">not reported</span>
                          ) : null}
                        </>
                      )}
                    </div>
                  )
                })}
              </div>
              {/* Visible prose, not a title= tooltip: these states explain an
                  *absence*, and a hover-only explanation is unreachable by
                  keyboard and touch users — and undiscoverable for everyone,
                  since no other chip is hoverable. */}
              {annotations.length > 0 ? (
                <ul className="mt-2 space-y-1">
                  {annotations.map((row) => (
                    <li key={row.field} className="text-xs leading-relaxed text-secondary">
                      <span className="font-mono font-semibold">{row.field}</span>: {row.note}
                    </li>
                  ))}
                </ul>
              ) : null}
              {mismatches.length > 0 ? (
                <p className="mt-2 text-xs leading-relaxed text-secondary">
                  DNS and the last report disagree — the record may have changed since that report.
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </Card>
  )
}

/**
 * The RFC 9989 tags, shown beside the record status the way SPF shows its lookup count:
 * `np=reject · t=y · psd=n`. Only the ones actually published; null when none are, which
 * is most domains today.
 */
function describeRfc9989Tags(dmarc: DnsDmarcRecord): string | null {
  const parts: string[] = []
  if (dmarc.nonExistentSubdomainPolicy) parts.push(`np=${dmarc.nonExistentSubdomainPolicy}`)
  if (dmarc.testing) parts.push(`t=${dmarc.testing}`)
  if (dmarc.publicSuffixDomain) parts.push(`psd=${dmarc.publicSuffixDomain}`)
  return parts.length > 0 ? parts.join(' · ') : null
}

/** Full sentence for assistive tech: the chips are terse by design. */
function describeComparison(row: RecordComparison): string {
  switch (row.status) {
    case 'inherited':
      return `${row.field}: ${row.note ?? 'not published'}`
    case 'not_reported':
      return `${row.field} published as ${row.published}, but ${row.note ?? 'not reported'}`
    case 'differs':
      return `${row.field}: DNS publishes ${row.published ?? 'nothing'}, reporters observed ${row.observed ?? 'nothing'}`
    default:
      return `${row.field}: ${row.published ?? 'nothing'}, matching reports`
  }
}

// --- Transport security (MTA-STS) ---

const MTA_STS_RECORD_META: Record<
  Exclude<MtaStsState['dnsRecordStatus'], null>,
  { label: string; badge: 'success' | 'danger' | 'warning' | 'neutral' }
> = {
  found: { label: 'Published', badge: 'success' },
  // Deliberately neutral, not danger: publishing MTA-STS is optional, and most
  // domains don't. The card renders this state quietly.
  missing: { label: 'Not configured', badge: 'neutral' },
  lookup_failed: { label: 'Lookup failed', badge: 'warning' },
  // Two or more STSv1 records, or one senders can't parse — RFC 8461 makes
  // both read as "no available policy", so this is worse than it sounds.
  invalid: { label: 'Invalid', badge: 'danger' },
}

const MTA_STS_MODE_META: Record<Exclude<MtaStsState['mode'], null>, { badge: 'success' | 'warning' | 'neutral' }> = {
  enforce: { badge: 'success' },
  testing: { badge: 'warning' },
  none: { badge: 'neutral' },
}

const MTA_STS_FETCH_LABEL: Record<Exclude<MtaStsState['fetchStatus'], null | 'ok'>, string> = {
  redirected: 'Redirected',
  http_error: 'HTTP error',
  tls_failed: 'TLS failed',
  connect_failed: 'Unreachable',
  timeout: 'Timed out',
  too_large: 'Too large',
}

/** Seconds as the round unit an operator would say: 86400 → "1 day". */
function formatMaxAge(seconds: number): string {
  if (seconds % 604800 === 0 && seconds >= 604800) {
    const weeks = seconds / 604800
    return `${weeks} week${weeks === 1 ? '' : 's'}`
  }
  if (seconds % 86400 === 0 && seconds >= 86400) {
    const days = seconds / 86400
    return `${days} day${days === 1 ? '' : 's'}`
  }
  return `${seconds}s`
}

/**
 * The domain's MTA-STS posture, from the state the worker pass persists — a
 * plain database read, so unlike the record inspection card nothing here waits
 * on live DNS or an HTTPS fetch. Recheck (staff only) runs those on demand.
 */
function TransportSecurityCard({ domainId }: { domainId: string }) {
  const { user } = useAuth()
  const staff = isStaff(user)
  const admin = isAdmin(user)
  const loader = useLoader(
    useCallback(async () => {
      const [state, policyResponse] = await Promise.all([
        fetchJson<MtaStsState>(`/api/v1/analytics/domains/${domainId}/mta-sts`),
        fetchJson<MtaStsPolicyResponse>(`/api/v1/domains/${domainId}/mta-sts-policy`),
      ])
      return { domainId, state, policyResponse }
    }, [domainId]),
  )
  const state = loader.data?.state ?? null
  const policyResponse = loader.data?.policyResponse ?? null
  const busy = loader.loading
  const { setData, reload: load } = loader
  const [rechecking, setRechecking] = useState(false)
  // Tagged with the domain it is about, like the recheck result below: this card is not
  // remounted when the route moves to another domain, and a late answer for the old one
  // must not land on the new one.
  const [recheckError, setRecheckError] = useState<{ domainId: string; message: string } | null>(
    null,
  )
  const error =
    (recheckError?.domainId === domainId ? recheckError.message : null) ??
    loadErrorMessage(loader.error, 'Failed to load MTA-STS state')

  const recheck = useCallback(async () => {
    setRechecking(true)
    setRecheckError(null)
    try {
      const payload = await fetchJson<MtaStsState>(
        `/api/v1/analytics/domains/${domainId}/mta-sts/recheck`,
        { method: 'POST' },
      )
      setData((current) =>
        current?.domainId === domainId ? { ...current, state: payload } : current,
      )
    } catch (failure) {
      setRecheckError({
        domainId,
        message: failure instanceof Error ? failure.message : 'Recheck failed',
      })
    } finally {
      setRechecking(false)
    }
  }, [domainId, setData])

  const status = state?.dnsRecordStatus
  const statusMeta = status ? MTA_STS_RECORD_META[status] : null
  const fetchFailed = state?.fetchStatus != null && state.fetchStatus !== 'ok'

  return (
    <Card pad>
      <div className="flex items-start justify-between gap-3">
        <CardHeader
          title="Transport security (MTA-STS)"
          description="Whether senders are told to require verified TLS when delivering to this domain — the _mta-sts record, the policy file, and its MX coverage"
        />
        {staff && state?.checked !== undefined ? (
          <Button variant="outline" size="sm" onClick={() => void recheck()} disabled={rechecking || busy}>
            {rechecking ? (
              <Icon name="loader-circle" size={14} className="animate-spin" />
            ) : (
              <Icon name="refresh-cw" size={14} />
            )}
            Recheck now
          </Button>
        ) : null}
      </div>
      {busy ? (
        <div className="flex items-center gap-2 py-4 text-sm text-secondary">
          <Icon name="loader-circle" size={16} className="animate-spin" />
          Loading MTA-STS state…
        </div>
      ) : error ? (
        <p className="rounded-md border border-(--status-danger-bg) bg-(--status-danger-bg) px-3 py-2 text-sm text-(--status-danger-fg)">
          {error}
        </p>
      ) : !state ? null : !state.checked ? (
        <p className="py-2 text-sm text-secondary">
          Not checked yet — the worker&apos;s MTA-STS pass hasn&apos;t reached this domain.
        </p>
      ) : status === 'missing' ? (
        <div className="flex items-center gap-2 py-2">
          <Badge variant="neutral">Not configured</Badge>
          <p className="text-sm text-secondary">
            This domain doesn&apos;t publish an MTA-STS policy. Optional — it tells senders to require
            verified TLS when delivering here.
          </p>
        </div>
      ) : (
        <div className="space-y-5">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <PanelSectionTitle>MTA-STS record</PanelSectionTitle>
              {statusMeta ? <Badge variant={statusMeta.badge}>{statusMeta.label}</Badge> : null}
              {state.policyId ? (
                <span className="font-mono text-xs text-secondary">id {state.policyId}</span>
              ) : null}
              {status === 'lookup_failed' && state.lastChangedAtUtc ? (
                <span className="text-xs text-secondary">
                  showing last known state · verified {formatRelativeOrDate(state.lastChangedAtUtc)}
                </span>
              ) : null}
            </div>
            {state.rawRecord ? (
              <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-border bg-surface-sunken px-3 py-2 font-mono text-xs leading-relaxed text-body">
                {state.rawRecord}
              </pre>
            ) : null}
          </div>

          {state.fetchStatus ? (
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <PanelSectionTitle>Policy file</PanelSectionTitle>
                {state.fetchStatus === 'ok' ? (
                  state.policyValid === false ? (
                    <Badge variant="danger">Invalid</Badge>
                  ) : (
                    <Badge variant="success">Fetched</Badge>
                  )
                ) : (
                  <Badge variant="danger">{MTA_STS_FETCH_LABEL[state.fetchStatus]}</Badge>
                )}
                {state.mode ? (
                  <Badge variant={MTA_STS_MODE_META[state.mode].badge}>mode: {state.mode}</Badge>
                ) : null}
                {state.maxAgeSeconds != null ? (
                  <span className="font-mono text-xs text-secondary">
                    max_age {formatMaxAge(state.maxAgeSeconds)}
                  </span>
                ) : null}
                {fetchFailed && state.lastFetchOkAtUtc ? (
                  <span className="text-xs text-secondary">
                    last fetched ok {formatRelativeOrDate(state.lastFetchOkAtUtc)}
                  </span>
                ) : null}
              </div>
              {state.policyBody ? (
                <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-border bg-surface-sunken px-3 py-2 font-mono text-xs leading-relaxed text-body">
                  {state.policyBody}
                </pre>
              ) : null}
            </div>
          ) : null}

          {state.mxHosts.length > 0 ? (
            <div>
              <PanelSectionTitle>MX coverage</PanelSectionTitle>
              <ul className="mt-2 space-y-1.5">
                {state.mxHosts.map((mx) => (
                  <li
                    key={`${mx.preference}-${mx.host}`}
                    className={cn(
                      'flex items-start gap-1.5 text-xs leading-relaxed',
                      mx.matched === false ? 'text-(--status-danger-fg)' : 'text-secondary',
                    )}
                  >
                    <Icon
                      name={mx.matched === false ? 'triangle-alert' : mx.matched === true ? 'circle-check' : 'info'}
                      size={13}
                      className="mt-px shrink-0"
                    />
                    <span>
                      <span className="font-mono font-semibold">{mx.host}</span>
                      <span className="font-mono"> · {mx.preference}</span>
                      {mx.matched === false ? ' — not covered by any mx pattern' : null}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : state.mxLookupStatus === 'lookup_failed' ? (
            <p className="text-xs text-(--status-warn-fg)">
              MX lookup failed — the policy&apos;s mx patterns could not be cross-checked.
            </p>
          ) : null}

          {state.issues.length > 0 ? (
            <ul className="space-y-1">
              {state.issues.map((issue) => (
                <li
                  key={issue}
                  className="flex items-start gap-1.5 text-xs leading-relaxed text-(--status-warn-fg)"
                >
                  <Icon name="triangle-alert" size={13} className="mt-px shrink-0" />
                  {issue}
                </li>
              ))}
            </ul>
          ) : null}

          <p className="text-xs text-secondary">
            {state.lastCheckedAtUtc ? `Checked ${formatRelativeOrDate(state.lastCheckedAtUtc)}` : null}
            {state.previousPolicyId && state.policyIdChangedAtUtc
              ? ` · id changed ${formatRelativeOrDate(state.policyIdChangedAtUtc)} (${state.previousPolicyId} → ${state.policyId ?? '—'})`
              : null}
          </p>
        </div>
      )}
      {!busy && !error && policyResponse ? (
        <HostedPolicySection
          response={policyResponse}
          monitoring={state}
          readiness={state?.readiness ?? null}
          admin={admin}
          onChanged={() => void load()}
        />
      ) : null}
    </Card>
  )
}

const MAX_AGE_PRESETS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '86400', label: '1 day' },
  { value: '604800', label: '1 week' },
  { value: '1209600', label: '2 weeks' },
  { value: '2592000', label: '30 days' },
  { value: 'custom', label: 'Custom (seconds)' },
]

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-label={`Copy ${label}`}
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(() => {
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1500)
        })
      }}
    >
      <Icon name={copied ? 'circle-check' : 'copy'} size={13} />
    </Button>
  )
}

/** A labeled DNS record with its value in mono and a copy affordance. */
function PublishRow({ label, name, value }: { label: string; name: string; value: string }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <span className="w-16 shrink-0 text-secondary">{label}</span>
      <span className="font-mono font-semibold text-body">{name}</span>
      <Icon name="arrow-right" size={12} className="shrink-0 text-secondary" aria-hidden />
      <span className="break-all font-mono text-body">{value}</span>
      <CopyButton value={value} label={label} />
    </div>
  )
}

/**
 * The hosted-policy half of the card: this instance serving the policy file for
 * the domain. Deliberately renders in every monitoring state — a domain with no
 * MTA-STS record yet is exactly the one worth hosting a policy for.
 */
function HostedPolicySection({
  response,
  monitoring,
  readiness,
  admin,
  onChanged,
}: {
  response: MtaStsPolicyResponse
  monitoring: MtaStsState | null
  readiness: MtaStsReadiness | null
  admin: boolean
  onChanged: () => void
}) {
  const [editorOpen, setEditorOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [promoting, setPromoting] = useState(false)
  const policy = response.policy

  const promote = async () => {
    if (!policy) return
    if (!window.confirm(
      `Move ${response.domainName} to enforce? Conforming senders will refuse delivery via any MX ` +
      'the policy does not cover, or when TLS fails. The record id changes — the TXT record needs updating.',
    )) {
      return
    }

    setPromoting(true)
    setDeleteError(null)
    try {
      await fetchJson<MtaStsPolicyResponse>(`/api/v1/domains/${response.domainId}/mta-sts-policy`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          mode: 'enforce',
          maxAgeSeconds: policy.maxAgeSeconds,
          mxPatterns: policy.mxPatterns,
        }),
      })
      setNotice('Promoted to enforce — the id changed; update the TXT record above.')
      onChanged()
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : 'Failed to promote the policy')
    } finally {
      setPromoting(false)
    }
  }

  // Hosted and enabled, but the checker has never once fetched it: that is a
  // setup window (CNAME or proxy not wired yet), rendered as guidance rather
  // than failure. The alert evaluator suppresses mta_sts_broken on the same rule.
  const waitingForDns =
    policy?.enabled === true && monitoring?.checked === true && monitoring.lastFetchOkAtUtc === null

  const removePolicy = async () => {
    if (!window.confirm(
      `Stop hosting the MTA-STS policy for ${response.domainName}? The client's mta-sts CNAME ` +
      'and _mta-sts TXT records should be removed too, or senders will see a broken policy host.',
    )) {
      return
    }

    setDeleteError(null)
    try {
      await fetchJson<void>(`/api/v1/domains/${response.domainId}/mta-sts-policy`, { method: 'DELETE' })
      setNotice(null)
      onChanged()
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : 'Failed to delete the policy')
    }
  }

  return (
    <div className="mt-5 border-t border-border pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <PanelSectionTitle>Hosted policy</PanelSectionTitle>
        {policy ? (
          policy.enabled ? (
            <Badge variant={MTA_STS_MODE_META[policy.mode].badge}>mode: {policy.mode}</Badge>
          ) : (
            <Badge variant="neutral">Hosting off</Badge>
          )
        ) : null}
        {policy ? (
          <span className="font-mono text-xs text-secondary">
            id {policy.policyId} · max_age {formatMaxAge(policy.maxAgeSeconds)}
          </span>
        ) : null}
        {admin ? (
          <span className="ml-auto flex gap-1.5">
            {policy ? (
              <>
                <Button variant="outline" size="sm" onClick={() => setEditorOpen(true)}>
                  <Icon name="pencil" size={13} />
                  Edit
                </Button>
                <Button variant="ghost" size="sm" onClick={() => void removePolicy()}>
                  <Icon name="trash-2" size={13} />
                </Button>
              </>
            ) : (
              <Button variant="outline" size="sm" onClick={() => setEditorOpen(true)}>
                <Icon name="plus" size={13} />
                Host MTA-STS policy
              </Button>
            )}
          </span>
        ) : null}
      </div>

      {!policy ? (
        <p className="mt-2 text-xs leading-relaxed text-secondary">
          Not hosted here. This instance can serve the policy file for {response.domainName} — onboarding
          is one CNAME plus one TXT record, no per-domain web hosting.
        </p>
      ) : (
        <div className="mt-3 space-y-3">
          {/* Suppressed while waitingForDns: that banner already covers this
              ground more specifically, and showing both is two banners
              disagreeing about the same underlying fact. */}
          {readiness && readiness.status !== 'not_applicable' && !waitingForDns ? (
            <Notice
              tone={readiness.status === 'ready' ? 'ok' : readiness.status === 'not_ready' ? 'danger' : 'warn'}
            >
              <span className="flex flex-wrap items-center gap-2">
                {readiness.status === 'ready' ? (
                  <>
                    Ready to enforce
                    {readiness.evidenceBasis === 'tls_rpt'
                      ? ` — reporters saw no STS failures across ${readiness.totalSessions.toLocaleString()} sessions in the last ${readiness.gateWindowDays} days.`
                      : ` — no TLS reporter covers this domain; based on ${readiness.daysInTesting} clean days in testing.`}
                    {admin ? (
                      <Button size="sm" onClick={() => void promote()} disabled={promoting}>
                        Promote to enforce
                      </Button>
                    ) : null}
                  </>
                ) : (
                  (readiness.blockedReason ?? 'Not ready to enforce yet.')
                )}
              </span>
            </Notice>
          ) : null}
          {notice ? <Notice tone="warn">{notice}</Notice> : null}
          {deleteError ? <Notice tone="danger">{deleteError}</Notice> : null}
          {waitingForDns ? (
            <Notice tone="warn">
              Waiting for DNS — the policy file has never been fetched from the public endpoint yet.
              Create the records below (and make sure the reverse proxy routes {response.cnameRecordName}),
              then use Recheck now.
            </Notice>
          ) : null}
          {!policy.enabled ? (
            <p className="text-xs text-secondary">
              Hosting is off — the settings are kept, but the public endpoint answers 404 for this domain.
            </p>
          ) : null}
          <div>
            <div className="text-xs font-semibold text-body">Records to publish on {response.domainName}</div>
            <div className="mt-1.5 space-y-1.5">
              <PublishRow
                label="CNAME"
                name={response.cnameRecordName}
                value={response.cnameTarget ?? 'set MtaSts__PolicyHost to show the target'}
              />
              <PublishRow label="TXT" name={policy.txtRecordName} value={policy.txtRecordValue} />
            </div>
            <p className="mt-1.5 text-xs text-secondary">
              Served at{' '}
              <a className="font-mono underline" href={policy.policyUrl} target="_blank" rel="noreferrer">
                {policy.policyUrl}
              </a>
            </p>
          </div>
          {policy.mxPatterns.length > 0 ? (
            <div className="text-xs text-secondary">
              mx patterns:{' '}
              <span className="font-mono text-body">{policy.mxPatterns.join(', ')}</span>
            </div>
          ) : null}
        </div>
      )}

      {editorOpen ? (
        <MtaStsPolicyEditor
          response={response}
          onClose={() => setEditorOpen(false)}
          onSaved={(idChanged) => {
            setEditorOpen(false)
            setNotice(idChanged
              ? 'Policy content changed, so the id moved — update the TXT record above or senders keep the old policy until max_age expires.'
              : null)
            onChanged()
          }}
        />
      ) : null}
    </div>
  )
}

// --- TLS reporting (TLS-RPT) ---

const TLS_CATEGORY_BADGE: Record<string, 'danger' | 'warning' | 'neutral'> = {
  sts: 'danger',       // this policy breaking delivery — the gate's blocker
  dane: 'warning',
  transport: 'warning', // a receiving MX misconfigured — not this policy's fault
  other: 'neutral',
}

const TLS_RPT_RECORD_META: Record<
  TlsRptRecord['status'],
  { label: string; badge: 'success' | 'danger' | 'warning' | 'neutral' }
> = {
  found: { label: 'Published', badge: 'success' },
  // Neutral, not danger, for the same reason MTA-STS is: publishing TLS-RPT is
  // optional and most domains don't. It is a prerequisite for reports, not a
  // security failing.
  missing: { label: 'Not configured', badge: 'neutral' },
  lookup_failed: { label: 'Lookup failed', badge: 'warning' },
  // Not exactly one usable record — RFC 8460 §3 has reporters treat that as no
  // TLS-RPT at all, so the domain gets nothing while looking configured.
  invalid: { label: 'Invalid', badge: 'danger' },
}

/**
 * Why zero sessions, in the domain's own terms. The record is what makes the
 * difference legible: without it no reporter was ever asked, so waiting longer
 * cannot help.
 */
function noSessionsCopy(status: TlsRptRecord['status']): ReactNode {
  switch (status) {
    case 'missing':
      return (
        <>
          No TLS reports received in this window. This domain publishes no{' '}
          <span className="font-mono">_smtp._tls</span> record, so nothing is inviting reporters
          to send any — publishing one is the prerequisite, and reporting is opt-in on the
          receiving side.
        </>
      )
    case 'invalid':
      return (
        <>
          No TLS reports received in this window. Reporters discard the record above and treat
          this domain as not implementing TLS-RPT, so while it stands nothing is inviting them.
        </>
      )
    case 'lookup_failed':
      return (
        <>
          No TLS reports received in this window. The{' '}
          <span className="font-mono">_smtp._tls</span> lookup failed, so whether reporters are
          being invited at all could not be checked.
        </>
      )
    default:
      return (
        <>
          No TLS reports received for this domain in this window. The record is published, so
          reporters have been invited — but reporting is opt-in on the sender side, and most
          domains attract few or none.
        </>
      )
  }
}

/**
 * TLS reporting, in its own card rather than a section of the MTA-STS one.
 * The two are separate mechanisms (RFC 8460 and RFC 8461): a domain can
 * publish either without the other, and TLS-RPT reports on DANE and plain
 * transport failures as readily as on STS policy breakage. Nesting it under
 * MTA-STS implied a dependency that does not exist — reported in #195.
 *
 * Loads on its own because it waits on a live DNS lookup, the same reason the
 * record inspection card does.
 */
/**
 * The rows: one per report, expanding to its messages. Exported for the test; the card
 * below owns loading and the include-info toggle.
 */
export function ReportNotesList({ notes }: { notes: ReportNotes }) {
  const [expanded, setExpanded] = useState<string | null>(null)

  return (
    <div className="mt-4 space-y-3">
      <p className="text-sm text-secondary">{reportNotesSummary(notes)}</p>
      {notes.reports.length > 0 ? (
        <ul className="divide-y divide-border border-t border-border">
          {notes.reports.map((report) => {
            const open = expanded === report.id
            return (
              <li key={report.id}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setExpanded(open ? null : report.id)}
                  className="flex w-full items-center gap-3 py-2 text-left text-sm"
                >
                  <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} className="shrink-0 text-secondary" />
                  <span className="min-w-0 flex-1 truncate">{report.organizationName}</span>
                  <span className="shrink-0 font-mono text-xs text-secondary">
                    {formatShortDate(report.rangeBeginUtc)} – {formatShortDate(report.rangeEndUtc)}
                  </span>
                  {/* A backfilled row's notes come from the parser that re-read the archived
                      mail on that date, not necessarily the one that stored the records. */}
                  {report.origin === 'backfill' ? (
                    <Badge variant="muted">
                      {report.messagesRecordedAtUtc
                        ? `re-parsed on ${formatShortDate(report.messagesRecordedAtUtc)}`
                        : 're-parsed later'}
                    </Badge>
                  ) : null}
                  <Badge variant={report.warningCount > 0 ? 'warning' : 'neutral'}>{noteCountLabel(report)}</Badge>
                </button>
                {open ? (
                  <ul className="mb-3 ml-7 space-y-1.5">
                    {report.messages.map((message, index) => (
                      <li key={index} className="flex items-start gap-2 text-sm">
                        <Badge variant={NOTE_SEVERITY_BADGE[message.severity]} className="shrink-0">
                          {message.severity}
                        </Badge>
                        <span className="min-w-0 wrap-break-word font-mono text-xs">{message.text}</span>
                      </li>
                    ))}
                    <li className="font-mono text-xs text-secondary">report id {report.reportId}</li>
                  </ul>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}

/**
 * What the parser had to say about this domain's reports: the values it repaired, the
 * records it dropped, the schema problems it saw. Quiet by default — most domains, most of
 * the time, have nothing here — so the card renders only when a report in the window
 * carries a note. A load failure is shown rather than hidden, because a card that vanishes
 * on error reads as "nothing wrong".
 */
function ReportNotesCard({ domainId, days }: { domainId: string; days: AnalyticsDays }) {
  const [includeInfo, setIncludeInfo] = useState(false)
  const loader = useLoader(
    useCallback(
      () =>
        fetchJson<ReportNotes>(
          `/api/v1/analytics/domains/${domainId}/report-notes?days=${days}&includeInfo=${includeInfo}`,
        ),
      [domainId, days, includeInfo],
    ),
  )
  const notes = loader.data ?? null
  const busy = loader.loading
  const error = loadErrorMessage(loader.error, 'Failed to load report notes')

  // Nothing while the first load is in flight, and nothing when there is nothing to say.
  // The toggle lives inside the card, so once shown the card stays through a reload.
  const nothingToShow = !notes || (notes.reportsWithWarnings === 0 && notes.reportsWithInfoOnly === 0)
  if (!error && nothingToShow) {
    return null
  }

  return (
    <Card pad>
      <CardHeader
        title="Report notes"
        description="What the parser had to say about this domain's reports: values it repaired, records it dropped, and schema problems it saw"
        actions={
          <label className="flex items-center gap-2 text-sm text-secondary">
            <input
              type="checkbox"
              checked={includeInfo}
              onChange={(event) => setIncludeInfo(event.target.checked)}
            />
            Show informational notes
          </label>
        }
      />
      {error ? (
        <p className="mt-4 rounded-md border border-(--status-danger-bg) bg-(--status-danger-bg) px-3 py-2 text-sm text-(--status-danger-fg)">
          {error}
        </p>
      ) : notes ? (
        // Kept mounted through a reload (the toggle), so an expanded row stays expanded;
        // the list only dims while the new answer is on its way.
        <div className={cn(busy && 'opacity-60')}>
          <ReportNotesList notes={notes} />
        </div>
      ) : null}
    </Card>
  )
}

function TlsReportingCard({ domainId, days }: { domainId: string; days: AnalyticsDays }) {
  const loader = useLoader(
    useCallback(
      () =>
        fetchJson<TlsRptSummary>(`/api/v1/analytics/domains/${domainId}/tls-rpt?days=${days}`),
      [domainId, days],
    ),
  )
  const summary = loader.data ?? null
  const busy = loader.loading
  const error = loadErrorMessage(loader.error, 'Failed to load TLS reporting')

  return (
    <Card pad>
      <CardHeader
        title="TLS reporting (TLS-RPT)"
        description="Whether senders are asked to report on TLS delivery to this domain — the _smtp._tls record — and what they reported"
      />
      {busy ? (
        <div className="flex items-center gap-2 py-4 text-sm text-secondary">
          <Icon name="loader-circle" size={16} className="animate-spin" />
          Looking up the TLS-RPT record…
        </div>
      ) : error ? (
        <p className="rounded-md border border-(--status-danger-bg) bg-(--status-danger-bg) px-3 py-2 text-sm text-(--status-danger-fg)">
          {error}
        </p>
      ) : summary ? (
        <div className="mt-4 space-y-5">
          <RecordBlock
            title="TLS-RPT (live DNS)"
            statusMeta={TLS_RPT_RECORD_META[summary.record.status]}
            raw={summary.record.raw}
            meta={summary.record.rua.length > 0 ? summary.record.rua.join(', ') : null}
            issues={summary.record.issues}
          />
          <TlsRptSessions summary={summary} />
        </div>
      ) : null}
    </Card>
  )
}

/**
 * Encryption in transit, as reporters saw it. Empty is the norm — TLS-RPT has
 * far fewer reporters than DMARC — so no data renders quietly, not as an error.
 */
function TlsRptSessions({ summary }: { summary: TlsRptSummary }) {
  if (summary.totalSessions === 0) {
    return (
      <div className="border-t border-border pt-4">
        <PanelSectionTitle>Encryption in transit</PanelSectionTitle>
        <p className="mt-2 text-xs leading-relaxed text-secondary">
          {noSessionsCopy(summary.record.status)}
        </p>
      </div>
    )
  }

  return (
    <div className="border-t border-border pt-4">
      <div className="flex flex-wrap items-center gap-2">
        <PanelSectionTitle>Encryption in transit</PanelSectionTitle>
        <Badge variant={summary.failedSessions === 0 ? 'success' : 'warning'}>
          {formatPercent(summary.successRate)} encrypted
        </Badge>
        <span className="text-xs text-secondary">
          {formatCompact(summary.totalSessions)} sessions · {summary.reporterCount} reporter
          {summary.reporterCount === 1 ? '' : 's'} · {formatShortDate(summary.window.beginUtc)} –{' '}
          {formatShortDate(summary.window.endUtc)}
        </span>
      </div>

      {summary.failuresByType.length > 0 ? (
        <div className="mt-3">
          <div className="text-xs font-semibold text-body">
            {formatCompact(summary.failedSessions)} failed session
            {summary.failedSessions === 1 ? '' : 's'}
          </div>
          <ul className="mt-1.5 space-y-1">
            {summary.failuresByType.map((failure) => (
              <li key={failure.resultType} className="flex flex-wrap items-center gap-2 text-xs">
                <Badge variant={TLS_CATEGORY_BADGE[failure.category] ?? 'neutral'}>
                  {failure.category}
                </Badge>
                <span className="font-mono text-body">{failure.resultType}</span>
                <span className="text-secondary">
                  {formatCompact(failure.failedSessions)} session{failure.failedSessions === 1 ? '' : 's'}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {summary.byReceivingMx.length > 0 ? (
        <div className="mt-3">
          <div className="text-xs font-semibold text-body">Failures by receiving MX</div>
          <ul className="mt-1.5 space-y-1">
            {summary.byReceivingMx.map((mx) => (
              <li key={mx.receivingMxHostname} className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-mono text-body">{mx.receivingMxHostname}</span>
                <span className="text-secondary">
                  {formatCompact(mx.failedSessions)} · {mx.resultTypes.join(', ')}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

/**
 * Create/edit dialog, with the bulk expander for same-provider fleets: apply
 * the same shape to sibling domains in one save. Only domains whose rendered
 * policy actually changes get a new id, and the results view lists exactly the
 * TXT records that now need updating.
 */
function MtaStsPolicyEditor({
  response,
  onClose,
  onSaved,
}: {
  response: MtaStsPolicyResponse
  onClose: () => void
  onSaved: (idChanged: boolean) => void
}) {
  const existing = response.policy
  const presetValue = existing && MAX_AGE_PRESETS.some((p) => p.value === String(existing.maxAgeSeconds))
    ? String(existing.maxAgeSeconds)
    : existing
      ? 'custom'
      : '604800'

  const [enabled, setEnabled] = useState(existing?.enabled ?? true)
  const [mode, setMode] = useState<MtaStsPolicyMode>(existing?.mode ?? 'testing')
  const [maxAgePreset, setMaxAgePreset] = useState(presetValue)
  const [maxAgeCustom, setMaxAgeCustom] = useState(String(existing?.maxAgeSeconds ?? 604800))
  const [patternsText, setPatternsText] = useState(existing?.mxPatterns.join('\n') ?? '')
  const [liveMx, setLiveMx] = useState<MtaStsLiveMx | null>(null)
  const [liveMxError, setLiveMxError] = useState<string | null>(null)
  const [bulkOpen, setBulkOpen] = useState(false)
  const [siblings, setSiblings] = useState<Domain[] | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [bulkResults, setBulkResults] = useState<MtaStsPolicyApplyOutcome[] | null>(null)

  useEffect(() => {
    let live = true
    void fetchJson<MtaStsLiveMx>(`/api/v1/analytics/domains/${response.domainId}/live-mx`)
      .then((result) => {
        if (live) setLiveMx(result)
      })
      .catch((loadError) => {
        if (live) setLiveMxError(loadError instanceof Error ? loadError.message : 'Lookup failed')
      })
    return () => {
      live = false
    }
    // Fetched once per dialog open — the domain doesn't change under this form.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const useLiveMx = () => {
    if (!liveMx || liveMx.hosts.length === 0) return
    setPatternsText(
      [...liveMx.hosts]
        .sort((a, b) => a.preference - b.preference)
        .map((h) => h.host)
        .join('\n'),
    )
  }

  const toggleBulk = async (open: boolean) => {
    setBulkOpen(open)
    if (open && siblings === null) {
      try {
        const domains = await fetchJson<Domain[]>(`/api/v1/domains?clientId=${response.clientId}`)
        setSiblings(domains.filter((d) => d.isActive && d.id !== response.domainId))
      } catch {
        setSiblings([])
      }
    }
  }

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setError(null)
    setSaving(true)
    const body = {
      enabled,
      mode,
      maxAgeSeconds: maxAgePreset === 'custom' ? Number(maxAgeCustom) : Number(maxAgePreset),
      mxPatterns: patternsText.split('\n').map((line) => line.trim()).filter(Boolean),
    }

    try {
      if (selected.size > 0) {
        const bulk = await fetchJson<MtaStsPolicyBulkApplyResponse>(
          `/api/v1/clients/${response.clientId}/mta-sts-policy/apply`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...body, domainIds: [response.domainId, ...selected] }),
          },
        )
        setBulkResults(bulk.results)
      } else {
        const updated = await fetchJson<MtaStsPolicyResponse>(
          `/api/v1/domains/${response.domainId}/mta-sts-policy`,
          { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
        )
        onSaved(existing !== null && updated.policy !== null && updated.policy.policyId !== existing.policyId)
      }
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Failed to save the policy')
    } finally {
      setSaving(false)
    }
  }

  const thisDomainResult = bulkResults?.find((r) => r.domainId === response.domainId)

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {existing ? `Edit hosted policy — ${response.domainName}` : `Host MTA-STS policy — ${response.domainName}`}
          </DialogTitle>
          <DialogDescription>
            Served at the well-known URL for senders that honor MTA-STS. Start in testing; move to
            enforce once TLS-RPT (or time) shows it clean.
          </DialogDescription>
        </DialogHeader>
        {bulkResults ? (
          <div className="space-y-3">
            <Notice tone="ok">
              Applied to {bulkResults.length} domain{bulkResults.length === 1 ? '' : 's'}. Each changed
              domain has its own TXT record to publish or update:
            </Notice>
            <ul className="max-h-64 space-y-1.5 overflow-y-auto">
              {bulkResults.map((result) => (
                <li key={result.domainId} className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-mono font-semibold">{result.domainName}</span>
                  <Badge variant={result.outcome === 'unchanged' ? 'neutral' : 'success'}>
                    {result.outcome}
                  </Badge>
                  {result.outcome !== 'unchanged' ? (
                    <>
                      <span className="break-all font-mono text-secondary">
                        {result.txtRecordName} → {result.txtRecordValue}
                      </span>
                      <CopyButton value={result.txtRecordValue} label={`TXT for ${result.domainName}`} />
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
            <div className="flex justify-end">
              <Button
                type="button"
                onClick={() => onSaved(thisDomainResult !== undefined && thisDomainResult.outcome !== 'unchanged' && existing !== null)}
              >
                Done
              </Button>
            </div>
          </div>
        ) : (
          <form className="grid gap-3" onSubmit={save}>
            <label className="grid gap-1 text-xs text-secondary">
              Mode
              <Select value={mode} onChange={(e) => setMode(e.target.value as MtaStsPolicyMode)}>
                <option value="testing">Testing — receivers report failures but still deliver</option>
                <option value="enforce">Enforce — senders refuse delivery when MX or TLS does not match</option>
                <option value="none">None — publish an explicit opt-out</option>
              </Select>
            </label>
            <label className="grid gap-1 text-xs text-secondary">
              Max age
              <span className="flex gap-2">
                <Select
                  className="flex-1"
                  value={maxAgePreset}
                  onChange={(e) => setMaxAgePreset(e.target.value)}
                >
                  {MAX_AGE_PRESETS.map((preset) => (
                    <option key={preset.value} value={preset.value}>
                      {preset.label}
                    </option>
                  ))}
                </Select>
                {maxAgePreset === 'custom' ? (
                  <Input
                    mono
                    className="w-32"
                    value={maxAgeCustom}
                    onChange={(e) => setMaxAgeCustom(e.target.value)}
                    placeholder="seconds"
                  />
                ) : null}
              </span>
            </label>
            <label className="grid gap-1 text-xs text-secondary">
              mx patterns — one per line{mode === 'none' ? ' (optional for mode none)' : ''}
              <textarea
                className="min-h-20 rounded-md border border-border bg-surface-card px-3 py-2 font-mono text-[16px] text-body focus-visible:outline-hidden focus-visible:shadow-(--focus-ring) sm:text-xs"
                value={patternsText}
                onChange={(e) => setPatternsText(e.target.value)}
                placeholder={'mx1.example.com\n*.mail.example.com'}
              />
            </label>
            <div className="rounded-md border border-border bg-surface-sunken px-3 py-2 text-xs">
              {!liveMx && !liveMxError ? (
                <span className="text-secondary">Looking up live MX records…</span>
              ) : liveMxError ? (
                <span className="text-secondary">Live MX lookup failed — check DNS directly if this persists.</span>
              ) : liveMx!.status === 'missing' ? (
                <span className="text-secondary">No MX records published for {response.domainName}.</span>
              ) : liveMx!.status === 'lookup_failed' ? (
                <span className="text-secondary">Live MX lookup failed — try again shortly.</span>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-x-3 gap-y-1">
                    <span className="text-secondary">Live MX:</span>
                    {[...liveMx!.hosts]
                      .sort((a, b) => a.preference - b.preference)
                      .map((h) => (
                        <span key={h.host} className="font-mono text-body">
                          {h.host} <span className="text-secondary">· {h.preference}</span>
                        </span>
                      ))}
                  </div>
                  <Button type="button" variant="outline" size="sm" onClick={useLiveMx}>
                    Use live MX
                  </Button>
                </div>
              )}
            </div>
            <label className="flex items-center gap-2 text-sm text-secondary">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              Serve this policy (off keeps the settings but answers 404)
            </label>

            <div className="rounded-md border border-border px-3 py-2">
              <label className="flex items-center gap-2 text-sm text-secondary">
                <input type="checkbox" checked={bulkOpen} onChange={(e) => void toggleBulk(e.target.checked)} />
                Also apply to other domains in this client
              </label>
              {bulkOpen ? (
                siblings === null ? (
                  <p className="mt-2 text-xs text-secondary">Loading domains…</p>
                ) : siblings.length === 0 ? (
                  <p className="mt-2 text-xs text-secondary">No other active domains in this client.</p>
                ) : (
                  <div className="mt-2 space-y-1">
                    <label className="flex items-center gap-2 text-xs text-secondary">
                      <input
                        type="checkbox"
                        checked={selected.size === siblings.length}
                        onChange={(e) =>
                          setSelected(e.target.checked ? new Set(siblings.map((d) => d.id)) : new Set())
                        }
                      />
                      Select all ({siblings.length})
                    </label>
                    <div className="max-h-40 space-y-1 overflow-y-auto pl-5">
                      {siblings.map((domain) => (
                        <label key={domain.id} className="flex items-center gap-2 text-xs text-secondary">
                          <input
                            type="checkbox"
                            checked={selected.has(domain.id)}
                            onChange={(e) => {
                              const next = new Set(selected)
                              if (e.target.checked) next.add(domain.id)
                              else next.delete(domain.id)
                              setSelected(next)
                            }}
                          />
                          <span className="font-mono">{domain.name}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                )
              ) : null}
            </div>

            {error ? <Notice tone="danger">{error}</Notice> : null}
            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" variant="secondary" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={saving}>
                {selected.size > 0 ? `Save and apply to ${selected.size + 1} domains` : 'Save'}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

// --- Expandable per-source detail panel ---

/**
 * The four RFC 9990 action dispositions, rendered next to the message total they have to
 * account for. `pass` earns its own badge rather than joining `none`: the reporter is
 * saying DMARC passed under an enforcing policy, not that it declined to act. Zero
 * buckets are still shown, so a reader can see the total is fully accounted for instead
 * of wondering which badge went missing.
 */
export function DispositionBadges({ dispositions }: { dispositions: SourceDetail['dispositions'] }) {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
      <span className="font-medium text-secondary">Dispositions</span>
      <Badge variant="neutral">none · {formatCompact(dispositions.none)}</Badge>
      <Badge variant="success">pass · {formatCompact(dispositions.pass)}</Badge>
      <Badge variant="warning">quarantine · {formatCompact(dispositions.quarantine)}</Badge>
      <Badge variant="danger">reject · {formatCompact(dispositions.reject)}</Badge>
    </div>
  )
}

type SourceDetailPanelProps = {
  domainId: string
  sourceIp: string
  days: AnalyticsDays
}

function SourceDetailPanel({ domainId, sourceIp, days }: SourceDetailPanelProps) {
  const loader = useLoader(
    useCallback(
      () =>
        fetchJson<SourceDetail>(
          `/api/v1/analytics/domains/${domainId}/source-detail?ip=${encodeURIComponent(sourceIp)}&days=${days}`,
        ),
      [domainId, sourceIp, days],
    ),
  )
  const busy = loader.loading
  // Never the previous source's detail while the next one loads: the panel sits under
  // a specific row, and another address's breakdown there would read as this one's.
  const detail = busy ? null : (loader.data ?? null)
  const error = loadErrorMessage(loader.error, 'Failed to load source detail')

  if (busy) {
    return (
      <div className="flex items-center gap-2 px-5 py-6 text-sm text-secondary">
        <Icon name="loader-circle" size={16} className="animate-spin" />
        Loading source detail…
      </div>
    )
  }

  if (error) {
    return (
      <div className="px-5 py-4">
        <p className="rounded-md border border-(--status-danger-bg) bg-(--status-danger-bg) px-3 py-2 text-sm text-(--status-danger-fg)">
          {error}
        </p>
      </div>
    )
  }

  if (!detail) return null

  const evaluated = [...detail.evaluated].sort((a, b) => b.messages - a.messages)

  return (
    <div className="space-y-4 px-5 py-4">
      {/* Policy-evaluated DKIM x SPF combos: this is what DMARC compliance is judged on. */}
      <section>
        <PanelSectionTitle>DMARC evaluation</PanelSectionTitle>
        <p className="mt-1 text-xs text-secondary">
          {formatCompact(detail.compliantMessages)} of {formatCompact(detail.messages)} messages
          compliant ({formatPercent(detail.complianceRate)}) — a message is compliant when DKIM or
          SPF passes with alignment.
        </p>
        {evaluated.length === 0 ? (
          <p className="mt-2 text-sm text-secondary">No evaluation results reported.</p>
        ) : (
          <div className="mt-2 flex flex-wrap gap-2">
            {evaluated.map((combo) => (
              <EvaluatedChip key={`${combo.dkim}-${combo.spf}`} combo={combo} />
            ))}
          </div>
        )}
        <DispositionBadges dispositions={detail.dispositions} />
      </section>

      {/* Raw auth results identify the actual sending service. */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="rounded-md border border-border bg-surface-card p-3">
          <PanelSectionTitle>Raw DKIM authentication</PanelSectionTitle>
          {detail.dkimAuth.length === 0 ? (
            <p className="mt-2 text-sm text-secondary">No DKIM signatures reported.</p>
          ) : (
            <div className="overflow-x-auto">
              <Table className="mt-1">
                <TableHeader>
                  <TableRow>
                    <TableHead>Domain</TableHead>
                    <TableHead>Selector</TableHead>
                    <TableHead>Result</TableHead>
                    <TableHead className="text-right">Messages</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {detail.dkimAuth.map((row, index) => (
                    <TableRow key={`${row.domain}-${row.selector ?? ''}-${row.result}-${index}`}>
                      <TableCell mono className="break-all">
                        {row.domain}
                      </TableCell>
                      <TableCell mono>{row.selector ?? '—'}</TableCell>
                      <TableCell>
                        <span className={cn('font-medium', resultTone(row.result))}>
                          {row.result}
                        </span>
                      </TableCell>
                      <TableCell align="right" className="tabular-nums">
                        {formatCompact(row.messages)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </section>

        <section className="rounded-md border border-border bg-surface-card p-3">
          <PanelSectionTitle>Raw SPF authentication</PanelSectionTitle>
          {detail.spfAuth.length === 0 ? (
            <p className="mt-2 text-sm text-secondary">No SPF checks reported.</p>
          ) : (
            <div className="overflow-x-auto">
              <Table className="mt-1">
                <TableHeader>
                  <TableRow>
                    <TableHead>Domain</TableHead>
                    <TableHead>Scope</TableHead>
                    <TableHead>Result</TableHead>
                    <TableHead className="text-right">Messages</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {detail.spfAuth.map((row, index) => (
                    <TableRow key={`${row.domain}-${row.scope ?? ''}-${row.result}-${index}`}>
                      <TableCell mono className="break-all">
                        {row.domain}
                      </TableCell>
                      <TableCell className="text-xs text-secondary">{row.scope ?? '—'}</TableCell>
                      <TableCell>
                        <span className={cn('font-medium', resultTone(row.result))}>
                          {row.result}
                        </span>
                      </TableCell>
                      <TableCell align="right" className="tabular-nums">
                        {formatCompact(row.messages)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </section>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <section className="rounded-md border border-border bg-surface-card p-3">
          <PanelSectionTitle>Header from</PanelSectionTitle>
          <ValueList items={detail.headerFroms} emptyText="No header-from domains reported." />
        </section>
        <section className="rounded-md border border-border bg-surface-card p-3">
          <PanelSectionTitle>Envelope from</PanelSectionTitle>
          <ValueList items={detail.envelopeFroms} emptyText="No envelope-from domains reported." nullSender />
        </section>
        <section className="rounded-md border border-border bg-surface-card p-3">
          <PanelSectionTitle>Reporters</PanelSectionTitle>
          {detail.reporters.length === 0 ? (
            <p className="mt-2 text-sm text-secondary">No reporters in this window.</p>
          ) : (
            <ul className="mt-2 space-y-1.5">
              {detail.reporters.map((reporter) => (
                <li key={reporter.organizationName} className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 break-all text-sm text-body">
                    {reporter.organizationName}
                    {/* RFC 9990's self-description, when the reporter sends one. Mono: it is a
                        version string, not prose. */}
                    {reporter.generator ? (
                      <span className="ml-2 font-mono text-xs text-secondary">{reporter.generator}</span>
                    ) : null}
                  </span>
                  <span className="whitespace-nowrap text-xs tabular-nums text-secondary">
                    {formatCompact(reporter.messages)} msgs · {formatCompact(reporter.reports)} rpts
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <section className="rounded-md border border-border bg-surface-card p-3">
        <PanelSectionTitle>Daily volume from {detail.sourceIp}</PanelSectionTitle>
        <TrendChart className="mt-2" data={trendData(detail.trend)} height={128} />
      </section>
    </div>
  )
}

// --- Page ---

/**
 * Renders a source IP, allowing IPv6 to wrap at its colons.
 *
 * The column has ~138px for text once padding and the chevron are spent. A worst-case
 * IPv4 (255.255.255.255) is 108px at the column's own text-xs (12px) and always fits.
 * IPv6 does not: even at the smaller text-[10px] this renders it at, an address with no
 * `::` run to compress (e.g. 2a00:1968:0:9:109:235:175:108) is 174px and still wraps.
 * What the smaller size buys is the common case — a compressed address like
 * 2001:4860:4860::8888 drops from ~156px (at 12px, the column's base size) to ~120px,
 * fitting on one line instead of wrapping to two.
 *
 * A <wbr> after each colon lets a long address fold at a group boundary and never
 * mid-hextet, so nothing is truncated and an address that does wrap still reads cleanly.
 * IPv4 has no colons and is returned untouched, inheriting the column's own size.
 */
function SourceIpText({ ip }: { ip: string }) {
  if (!ip.includes(':')) return <>{ip}</>
  const groups = ip.split(':')
  return (
    // A size down from the column's own text-xs — IPv6 is the address family with
    // room to lose, since it's the one wrapping, and dropping a size buys back some
    // of what wrapping was trying to avoid without widening the column.
    <span className="text-[10px]">
      {groups.map((group, i) => (
        <span key={i}>
          {group}
          {i < groups.length - 1 ? (
            <>
              :<wbr />
            </>
          ) : null}
        </span>
      ))}
    </span>
  )
}

/**
 * The first cell of a source row: the IP, as the expander for its detail panel.
 *
 * A source whose IP the reporter never sent gets neither — the panel is fetched by IP and
 * cannot load without one, so an expander there could only ever produce an error banner
 * (#190). The row itself stays, because its message counts are real; it just says so.
 * Exported for its own test, since which of the two branches renders is the whole point.
 */
export function SourceIpCell({
  ip,
  expanded,
  onToggle,
}: {
  ip: string
  expanded: boolean
  onToggle: () => void
}) {
  if (!isAttributableSource(ip)) {
    return (
      <span
        // text-xs is the column's own size, matching the IP that would otherwise be here.
        className="text-xs text-secondary italic"
        title="This reporter sent these messages without a source IP, so they cannot be attributed to a sender."
      >
        {UNATTRIBUTED_SOURCE_LABEL}
      </span>
    )
  }

  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={(event) => {
        event.stopPropagation()
        onToggle()
      }}
      className="inline-flex items-start gap-1.5 rounded-xs text-left font-mono text-xs font-medium text-body transition-colors hover:text-link focus-visible:shadow-(--focus-ring) focus-visible:outline-hidden"
    >
      <Icon
        name="chevron-right"
        size={14}
        className={cn('mt-0.5 shrink-0 text-secondary transition-transform', expanded && 'rotate-90')}
      />
      <span>
        <SourceIpText ip={ip} />
      </span>
    </button>
  )
}

// Quarantined and Rejected moved into the expanded row, so 8 remain in the table.
const SOURCE_COLUMN_COUNT = 8

const NO_SOURCES: DomainSourceAnalytics[] = []

// The reverse-DNS hostname sits on its own row spanning the first four columns
// (Source IP, Messages, Failed, Compliance) rather than inside the Source IP cell.
// A 64-character AWS/Outlook hostname is 375px wide and was forcing that one column
// to 419px, which is most of why this table needed 1425px in a 1038px container.
// Spanning four columns gives it ~531px to use without widening anything.
const SOURCE_HOSTNAME_COLSPAN = 4

export function DomainDetailPage() {
  const { domainId = '' } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const days = parseAnalyticsDays(searchParams.get('days'))
  const clientParam = searchParams.get('client')
  // Carried through untouched so the back link lands on the posture view the user
  // drilled in from; this page never reads it for anything else.
  const statusParam = searchParams.get('status')
  const selectedSource = searchParams.get('source')

  const loader = useLoader(
    useMemo(
      () =>
        domainId
          ? async () => {
              const [drilldown, sources, guidance] = await Promise.all([
                fetchJson<DomainDrilldown>(
                  `/api/v1/analytics/domains/${domainId}/drilldown?days=${days}`,
                ),
                fetchJson<DomainSourceAnalytics[]>(
                  `/api/v1/analytics/domains/${domainId}/sources?days=${days}`,
                ),
                fetchJson<EnforcementGuidance>(
                  `/api/v1/analytics/domains/${domainId}/enforcement?days=${days}`,
                ),
              ])
              return { drilldown, sources, guidance }
            }
          : null,
      [domainId, days],
    ),
  )
  const drilldown = loader.data?.drilldown ?? null
  const guidance = loader.data?.guidance ?? null
  const sources = loader.data?.sources ?? NO_SOURCES
  const busy = loader.loading
  const { reload: reloadLoader } = loader
  const reloadAnalytics = useCallback(() => void reloadLoader(), [reloadLoader])
  const notFound = loader.error instanceof ApiError && loader.error.status === 404
  const error = notFound ? null : loadErrorMessage(loader.error, 'Failed to load domain analytics')
  const [sortKey, setSortKey] = useState<SourceSortKey | null>(null)
  const [sortDir, setSortDir] = useState<SortDir>('desc')

  usePageTitle(drilldown?.domain?.name ?? 'Domain')
  // Reverse-DNS enrichment, resolved per row as it scrolls into view: this table
  // renders every source it has and a real domain reached 1176 of them.
  const { hostnames, observeSource } = useHostnames()

  // When a source is selected (e.g. by clicking a blocking IP in the
  // enforcement card), bring its row into view — the sources table can be far
  // below the fold, so expanding it silently looked like nothing happened.
  useEffect(() => {
    if (!selectedSource) return
    const row = document.getElementById(`source-row-${selectedSource}`)
    row?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [selectedSource, sources])

  // Back link to the domains list, preserving the window and client filter it was opened with.
  const backHref = useMemo(() => {
    const params = new URLSearchParams()
    if (days !== 30) params.set('days', String(days))
    if (clientParam) params.set('client', clientParam)
    if (statusParam) params.set('status', statusParam)
    const query = params.toString()
    return query ? `/domains?${query}` : '/domains'
  }, [days, clientParam, statusParam])

  const setDays = (next: AnalyticsDays) => {
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev)
        if (next === 30) params.delete('days')
        else params.set('days', String(next))
        return params
      },
      { replace: true },
    )
  }

  // ?source=<ip> drives the (single) expanded row, so expanded state is linkable.
  const toggleSource = (ip: string) => {
    // An empty ip would put a bare `?source=` in the URL and expand a row whose detail
    // panel cannot load. Callers guard too; this is the one that cannot be forgotten.
    if (!isAttributableSource(ip)) return
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev)
        if (params.get('source') === ip) params.delete('source')
        else params.set('source', ip)
        return params
      },
      { replace: true },
    )
  }

  const handleSort = (key: SourceSortKey) => {
    if (key === sortKey) {
      setSortDir((dir) => (dir === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortKey(key)
      setSortDir(defaultSortDir[key])
    }
  }

  const ariaSort: 'ascending' | 'descending' = sortDir === 'asc' ? 'ascending' : 'descending'

  // Server order (failed desc, then messages desc) until a column sort is chosen.
  const sortedSources = useMemo(() => {
    if (!sortKey) return sources
    return [...sources].sort((a, b) => compareSources(a, b, sortKey, sortDir))
  }, [sources, sortKey, sortDir])

  if (notFound) {
    return (
      <Card pad>
        <div className="flex flex-col items-center gap-3 py-16 text-center">
          <Icon name="search" size={40} className="text-faint" />
          <div>
            <p className="text-base font-semibold text-body">Domain not found</p>
            <p className="mt-1 max-w-md text-sm text-secondary">
              This domain does not exist or may have been removed.
            </p>
          </div>
          <Button asChild variant="secondary" size="sm">
            <Link to={backHref}>
              <Icon name="chevron-left" size={14} />
              Back to domains
            </Link>
          </Button>
        </div>
      </Card>
    )
  }

  const domain = drilldown?.domain
  const totals = drilldown?.totals
  const enforcement =
    totals && domain
      ? resolveEnforcementStatus(totals.messages, totals.complianceRate, domain.publishedPolicy)
      : null
  const enfMeta = enforcement ? ENFORCEMENT_STATUS_META[enforcement] : null
  const alignment = domain ? alignmentSummary(domain) : null

  // Every tile below distinguishes "no mail reported" from "all of it failed", so
  // the condition is named once rather than re-derived per tile.
  const noReportedMail = !totals || totals.messages === 0
  const dispositionSegments = dispositionBreakdown(totals)
  const alignmentCarrier = describeAlignmentCarrier(totals)

  const subtitleParts: string[] = []
  if (domain && domain.clientSlug !== 'default') subtitleParts.push(domain.clientName)
  if (drilldown) {
    subtitleParts.push(
      drilldown.window.anchoredToLatestData
        ? `data through ${formatFullDate(drilldown.window.endUtc)}`
        : `last ${drilldown.window.days} days`,
    )
  }

  return (
    <>
      <div className="mb-5">
        <Link
          to={backHref}
          className="inline-flex items-center gap-1.5 text-sm text-secondary transition-colors hover:text-link"
        >
          <Icon name="chevron-left" size={14} />
          Domains
        </Link>
        <div className="mt-2.5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
          <div className="min-w-0">
            <h1 className="break-all font-mono text-xl font-semibold tracking-tight text-body">
              {domain?.name ?? 'Domain drill-down'}
            </h1>
            {subtitleParts.length > 0 ? (
              <p className="mt-1 text-sm text-secondary">{subtitleParts.join(' · ')}</p>
            ) : null}
          </div>
          <DaysSelector value={days} onChange={setDays} disabled={busy} />
        </div>
        {domain && enfMeta ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {/* No report has ever named a policy, so asserting p=none beside a
                "No data" badge would be a claim we cannot support — the domain
                may well publish p=reject. Matches the Domains list. */}
            {domain.publishedPolicy ? (
              <PolicyBadge policy={domain.publishedPolicy} />
            ) : (
              <span className="text-xs text-faint">policy unknown</span>
            )}
            <Badge variant={enfMeta.badge}>{enfMeta.label}</Badge>
            {domain.clientSlug === 'default' ? (
              <Badge variant="warning">Default — needs client</Badge>
            ) : null}
            <Badge variant={domain.isActive ? 'success' : 'neutral'}>
              {domain.isActive ? 'Active' : 'Inactive'}
            </Badge>
            {alignment ? (
              <span className="font-mono text-xs text-secondary">{alignment}</span>
            ) : null}
          </div>
        ) : null}
      </div>

      {error ? (
        <div className="mb-3.5 rounded-md border border-(--status-danger-bg) bg-(--status-danger-bg) px-3 py-2 text-sm text-(--status-danger-fg)">
          {error}
        </div>
      ) : null}

      {!drilldown && busy ? (
        <div className="flex justify-center py-20">
          <Icon name="loader-circle" size={24} className="animate-spin text-secondary" />
        </div>
      ) : null}

      {drilldown && totals && domain ? (
        <div className={cn('space-y-3.5 transition-opacity', busy && 'opacity-60')}>
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard
              label="Compliance"
              value={noReportedMail ? '—' : formatPercent(totals.complianceRate)}
            >
              {noReportedMail ? (
                <p className="text-xs text-secondary">No reports in this window.</p>
              ) : (
                <>
                  <ComplianceSplitBar
                    compliant={totals.compliantMessages}
                    messages={totals.messages}
                  />
                  <p className="mt-1.5 text-xs text-secondary">
                    {formatCompact(totals.compliantMessages)} of {formatCompact(totals.messages)}{' '}
                    messages aligned
                  </p>
                </>
              )}
            </StatCard>

            {/* DKIM and SPF share a tile because DMARC reads them together: a
                message passes when *either* aligns, so the two rates only mean
                something side by side. The headline names the mechanism actually
                carrying that alignment, which is what decides how much a
                forwarding path costs this domain. */}
            <StatCard
              label="Alignment"
              value={noReportedMail ? '—' : formatPercent(alignmentCarrier.rate)}
              extra={noReportedMail ? undefined : alignmentCarrier.label}
            >
              <div className="flex flex-col gap-1">
                <MiniMeter
                  label="DKIM"
                  value={noReportedMail ? null : totals.dkimPassRate}
                  width={64}
                  title="Share of reported mail that passed DKIM alignment"
                />
                <MiniMeter
                  label="SPF"
                  value={noReportedMail ? null : totals.spfPassRate}
                  width={64}
                  title="Share of reported mail that passed SPF alignment"
                />
              </div>
            </StatCard>

            <StatCard label="Disposition" value={formatCompact(totals.messages)} extra="messages">
              {noReportedMail ? (
                <p className="text-xs text-secondary">Nothing reported to dispose of.</p>
              ) : (
                <>
                  {/* No explicit total: the segments already sum to the window's
                      messages in the normal case, and when overlapping reporters
                      push quarantine + reject past it, dividing by the sum keeps
                      the proportions right instead of overflowing the track. */}
                  <SegmentBar
                    segments={dispositionSegments}
                    height={8}
                    label={`Dispositions: ${describeSegments(dispositionSegments)}`}
                  />
                  <p className="mt-1.5 text-xs text-secondary">
                    {describeSegments(dispositionSegments)}
                  </p>
                </>
              )}
            </StatCard>

            {/* Divided by the window the server actually returned, not by the
                requested `days` — the window anchors to the newest report, so a
                7-day request against five days of data would otherwise understate
                the average by two days' worth. */}
            <StatCard
              label="Daily average"
              value={formatCompact(
                Math.round(totals.messages / Math.max(1, drilldown.window.days)),
              )}
              extra="per day"
            >
              <p className="text-xs text-secondary">
                over {drilldown.window.days} days, from {totals.reports.toLocaleString('en-US')}{' '}
                {totals.reports === 1 ? 'report' : 'reports'}
              </p>
            </StatCard>
          </div>

          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <StatCard label="Sending sources" value={totals.sources.toLocaleString('en-US')} />
            <StatCard label="Reporters" value={totals.reporters.toLocaleString('en-US')} />
          </div>

          <div className="grid grid-cols-1 items-start gap-3.5 lg:grid-cols-[1.6fr_1fr]">
            <Card pad>
              <CardHeader title="Message volume" description="Daily messages, compliant vs failed" />
              <TrendChart data={trendData(drilldown.trend)} height={170} legend />
            </Card>

            <Card pad>
              <CardHeader
                title="Path to enforcement"
                description="What stands between p=none and p=reject"
              />
              {guidance ? (
                <div
                  className={cn(
                    'mb-3.5 rounded-md border px-3 py-2.5',
                    guidance.readyToAdvance
                      ? 'border-(--status-ok-bg) bg-(--status-ok-bg)'
                      : 'border-(--status-warn-bg) bg-(--status-warn-bg)',
                  )}
                >
                  <div className="flex items-start gap-2">
                    <span
                      className="mt-px inline-flex"
                      style={{ color: guidance.readyToAdvance ? TONE_DOT.ok : TONE_DOT.warn }}
                    >
                      <Icon name={guidance.readyToAdvance ? 'circle-check' : 'triangle-alert'} size={16} />
                    </span>
                    <div className="min-w-0">
                      <div
                        className={cn(
                          'text-sm font-semibold',
                          guidance.readyToAdvance
                            ? 'text-(--status-ok-fg)'
                            : 'text-(--status-warn-fg)',
                        )}
                      >
                        {guidance.recommendedAction}
                      </div>
                      <p className="mt-0.5 text-xs leading-relaxed text-secondary">{guidance.rationale}</p>
                      <p className="mt-1 text-xs leading-relaxed text-secondary">
                        {enforcementEvidenceLine(guidance.evidence)}
                      </p>
                    </div>
                  </div>
                  <EnforcementStepRecord
                    change={guidance.recordChange}
                    // A step that changes a tag but produced no record means the live
                    // record could not be read — worth saying, rather than leaving the
                    // operator to wonder where the copy button went.
                    unavailable={
                      guidance.recommendedPolicy !== guidance.currentPolicy ||
                      guidance.recommendedTesting !== guidance.currentTesting
                    }
                  />
                  {!guidance.readyToAdvance && guidance.blockingSources.length > 0 ? (
                    <ul className="mt-2.5 space-y-1 border-t border-[color-mix(in_srgb,currentColor_12%,transparent)] pt-2">
                      {guidance.blockingSources.slice(0, 5).map((source) => (
                        <li key={source.sourceIp} className="flex items-baseline justify-between gap-3">
                          {isAttributableSource(source.sourceIp) ? (
                            <button
                              type="button"
                              onClick={() => toggleSource(source.sourceIp)}
                              className="min-w-0 break-all text-left font-mono text-xs text-body underline decoration-dotted underline-offset-2 hover:text-link"
                              title="Show this source in the table below"
                            >
                              {source.sourceIp}
                            </button>
                          ) : (
                            // Failing mail with no reported IP still blocks enforcement, so it
                            // belongs in this list — but it has no row below to expand.
                            <span className="min-w-0 text-xs text-secondary italic">
                              {UNATTRIBUTED_SOURCE_LABEL}
                            </span>
                          )}
                          <span className="whitespace-nowrap text-xs tabular-nums text-secondary">
                            {formatCompact(source.failedMessages)} failed
                          </span>
                        </li>
                      ))}
                      {guidance.blockingSourceCount > 5 ? (
                        <li className="text-xs text-secondary">
                          +{guidance.blockingSourceCount - 5} more below
                        </li>
                      ) : null}
                    </ul>
                  ) : null}
                </div>
              ) : null}
              <div className="flex flex-col gap-3">
                {buildEnforcementChecks(domain, totals).map((check) => (
                  <div key={check.title} className="flex items-start gap-2.5">
                    <span className="mt-px inline-flex" style={{ color: TONE_DOT[check.tone] }}>
                      <Icon name={TONE_ICON[check.tone]} size={16} />
                    </span>
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-body">{check.title}</div>
                      <div className="mt-0.5 font-mono text-xs text-secondary">{check.detail}</div>
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          </div>

          <RecordInspectionCard domainId={domainId} onRechecked={reloadAnalytics} />

          <TransportSecurityCard domainId={domainId} />

          <TlsReportingCard domainId={domainId} days={days} />

          <ReportNotesCard domainId={domainId} days={days} />

          {/* The centerpiece: per-source breakdown */}
          <Card>
            <div className="flex items-start justify-between gap-3 px-5 pt-5">
              <CardHeader
                title="Sending sources"
                description={`Per-IP DMARC results over the last ${days} days, worst offenders first — expand a row for the full authentication breakdown`}
              />
              <Badge variant="neutral">{sources.length} sources</Badge>
            </div>
            {sources.length === 0 ? (
              <p className="px-5 pb-6 pt-2 text-sm text-secondary">
                No sending sources reported in this window.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      {/* Bounded so a 316px IPv6 address folds at a colon rather than
                          making this the widest column in the table again. */}
                      <TableHead className="w-[190px]" aria-sort={sortKey === 'ip' ? ariaSort : undefined}>
                        <SortHeader label="Source IP" column="ip" sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                      </TableHead>
                      <TableHead className="text-right" aria-sort={sortKey === 'messages' ? ariaSort : undefined}>
                        <SortHeader label="Messages" column="messages" sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                      </TableHead>
                      <TableHead className="text-right" aria-sort={sortKey === 'failed' ? ariaSort : undefined}>
                        <SortHeader label="Failed" column="failed" sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                      </TableHead>
                      <TableHead aria-sort={sortKey === 'compliance' ? ariaSort : undefined}>
                        <SortHeader label="Compliance" column="compliance" sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                      </TableHead>
                      <TableHead className="text-right" aria-sort={sortKey === 'dkim' ? ariaSort : undefined}>
                        <SortHeader label="DKIM" column="dkim" sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                      </TableHead>
                      <TableHead className="text-right" aria-sort={sortKey === 'spf' ? ariaSort : undefined}>
                        <SortHeader label="SPF" column="spf" sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                      </TableHead>
                      <TableHead className="text-right" aria-sort={sortKey === 'reporters' ? ariaSort : undefined}>
                        <SortHeader label="Reporters" column="reporters" sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                      </TableHead>
                      <TableHead aria-sort={sortKey === 'lastSeen' ? ariaSort : undefined}>
                        <SortHeader label="Last seen" column="lastSeen" sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  {/* One tbody per source rather than one for the whole table. A source
                      occupies up to three rows — the values, the hostname beneath them,
                      and the expanded panel — and grouping them lets the divider and the
                      hover highlight belong to the source instead of to each row, which
                      is what makes the hostname read as part of the row above it. */}
                  {sortedSources.map((source) => {
                    // A source with no reported IP cannot be expanded, linked or resolved:
                    // every one of those is keyed by the IP. Its counts are still real, so
                    // the row stays — it just reads as unattributed and does nothing on click.
                    const attributable = isAttributableSource(source.sourceIp)
                    const expanded = attributable && selectedSource === source.sourceIp
                    const hostname = attributable ? hostnames[source.sourceIp] : undefined
                    return (
                      <tbody
                        key={source.sourceIp}
                        // Attaching this is what asks for the reverse-DNS name, once the
                        // group is near the viewport. An unattributed source has no
                        // address to look up, so it is left unobserved.
                        ref={attributable ? observeSource(source.sourceIp) : undefined}
                        className={cn(
                          'border-b border-(--gray-100) transition-colors duration-120 ease-out hover:bg-gray-50',
                          expanded && 'bg-gray-50',
                        )}
                      >
                        <TableRow
                          id={`source-row-${source.sourceIp}`}
                          // The tbody owns the divider and the hover, so the rows inside
                          // must not draw their own or the group looks like two rows.
                          className="border-0 hover:bg-transparent"
                          onClick={attributable ? () => toggleSource(source.sourceIp) : undefined}
                        >
                          <TableCell>
                            {/* IP only. The hostname used to live here and, at 375px for a
                                64-character Outlook name, it alone set this column's width. */}
                            <SourceIpCell
                              ip={source.sourceIp}
                              expanded={expanded}
                              onToggle={() => toggleSource(source.sourceIp)}
                            />
                          </TableCell>
                          <TableCell align="right" className="tabular-nums">
                            {formatCompact(source.messages)}
                          </TableCell>
                          <TableCell
                            align="right"
                            className={cn(
                              'tabular-nums',
                              source.failedMessages > 0 && 'font-medium text-(--status-danger-fg)',
                            )}
                          >
                            {formatCompact(source.failedMessages)}
                          </TableCell>
                          <TableCell>
                            <ComplianceBar value={source.complianceRate * 100} width={110} />
                          </TableCell>
                          <TableCell align="right" className="tabular-nums">
                            {formatPercent(source.dkimPassRate)}
                          </TableCell>
                          <TableCell align="right" className="tabular-nums">
                            {formatPercent(source.spfPassRate)}
                          </TableCell>
                          <TableCell align="right" className="tabular-nums">
                            {source.reporters.toLocaleString('en-US')}
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-secondary">
                            {formatRelativeOrDate(source.lastSeenUtc)}
                          </TableCell>
                        </TableRow>
                        {hostname ? (
                          <TableRow
                            className="border-0 hover:bg-transparent"
                            onClick={() => toggleSource(source.sourceIp)}
                          >
                            <TableCell
                              colSpan={SOURCE_HOSTNAME_COLSPAN}
                              // pt-0 closes the gap to the IP above; pl-9 lines the hostname
                              // up under the IP rather than under the chevron.
                              className="pt-0 pb-3 pl-9 text-xs text-secondary"
                            >
                              {hostname}
                            </TableCell>
                            {/* Empty filler spanning the remaining columns so the group's
                                hover/expanded background paints the full row width instead
                                of leaving the uncovered columns showing through as a blank
                                rectangle — this row still only reserves width for its own
                                colspan, so the layout stays as narrow as before. */}
                            <TableCell
                              colSpan={SOURCE_COLUMN_COUNT - SOURCE_HOSTNAME_COLSPAN}
                              className="pt-0 pb-3"
                            />
                          </TableRow>
                        ) : null}
                        {expanded ? (
                          <TableRow className="border-0 hover:bg-transparent">
                            <TableCell colSpan={SOURCE_COLUMN_COUNT} className="bg-gray-50 p-0">
                              {/* Quarantined and Rejected live here rather than as columns:
                                  the two of them cost 216px of table width, which is what
                                  kept this table wider than its container. */}
                              <dl className="flex gap-6 border-b border-(--gray-100) px-4 py-2.5 text-xs">
                                <div className="flex gap-1.5">
                                  <dt className="text-secondary">Quarantined</dt>
                                  <dd className="tabular-nums text-body">{formatCompact(source.quarantined)}</dd>
                                </div>
                                <div className="flex gap-1.5">
                                  <dt className="text-secondary">Rejected</dt>
                                  <dd className="tabular-nums text-body">{formatCompact(source.rejected)}</dd>
                                </div>
                              </dl>
                              <SourceDetailPanel
                                domainId={domainId}
                                sourceIp={source.sourceIp}
                                days={days}
                              />
                            </TableCell>
                          </TableRow>
                        ) : null}
                      </tbody>
                    )
                  })}
                </Table>
              </div>
            )}
          </Card>
        </div>
      ) : null}
    </>
  )
}
