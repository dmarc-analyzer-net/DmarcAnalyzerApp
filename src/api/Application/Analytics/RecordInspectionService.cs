using DmarcAnalyzer.Api.Application.Auth;
using DmarcAnalyzer.Api.Data;
using Microsoft.EntityFrameworkCore;

namespace DmarcAnalyzer.Api.Application.Analytics;

/// <summary>The record-inspection card's read side — see <see cref="RecordInspectionService"/>.</summary>
public interface IRecordInspectionService
{
    /// <summary>Live DNS DMARC/SPF records for the domain, compared against what reporters observed.</summary>
    Task<RecordInspectionDto?> InspectAsync(Guid domainId, CancellationToken ct);

    /// <summary>
    /// The same inspection with every lookup sent to DNS now instead of served from the
    /// resolver cache, for an operator who has just published or changed a record. Also
    /// stores the fresh DMARC policy on the domain, so the list views agree with the card.
    /// </summary>
    Task<RecordInspectionDto?> RecheckAsync(Guid domainId, CancellationToken ct);
}

/// <summary>
/// Performs the live-DNS half of the domain detail page: fetch and parse the
/// DMARC/SPF records, resolve inheritance, and compare against the
/// policy_published block reporters most recently echoed back.
/// </summary>
public sealed class RecordInspectionService(
    DmarcAnalyzerDbContext db,
    ICurrentUserContext currentUser,
    IDnsTxtResolver dns,
    IDmarcPolicyResolver policyResolver,
    IDnsPolicyCache policyCache) : IRecordInspectionService
{
    /// <inheritdoc />
    public async Task<RecordInspectionDto?> InspectAsync(Guid domainId, CancellationToken ct)
        => (await InspectCoreAsync(domainId, bypassCache: false, ct))?.Inspection;

    /// <inheritdoc />
    public async Task<RecordInspectionDto?> RecheckAsync(Guid domainId, CancellationToken ct)
    {
        var result = await InspectCoreAsync(domainId, bypassCache: true, ct);
        if (result is null)
        {
            return null;
        }

        // Without this the card would show the fresh answer while the Domains list kept the
        // cached one until the worker's next pass. A no-op when nothing changed.
        await policyCache.WriteBackAsync(domainId, result.Value.Effective, ct);
        return result.Value.Inspection;
    }

    private async Task<(RecordInspectionDto Inspection, EffectiveDmarcPolicy Effective)?> InspectCoreAsync(
        Guid domainId, bool bypassCache, CancellationToken ct)
    {
        var domain = await db.Domains
            .AsNoTracking()
            .Where(x => x.Id == domainId)
            .Select(x => new { x.Id, x.Name, x.ClientId })
            .SingleOrDefaultAsync(ct);

        // Cross-tenant ids read as not-found to avoid an existence oracle.
        if (domain is null || !currentUser.CanAccessClient(domain.ClientId))
        {
            return null;
        }

        // Same walk the list views use. Without it this card said "mail receivers apply no
        // policy" for a subdomain the Domains list showed as reject — two screens, one domain,
        // opposite answers.
        var dmarcTask = policyResolver.ResolveAsync(domain.Name, ct, bypassCache);
        var spfTask = dns.ResolveAsync(domain.Name, ct, bypassCache);

        var observedRow = await db.DmarcReports
            .AsNoTracking()
            .Where(x => x.DomainId == domainId)
            .OrderByDescending(x => x.RangeEndUtc)
            .ThenByDescending(x => x.IngestedAtUtc)
            .Select(x => new
            {
                x.PublishedPolicy,
                x.SubdomainPolicy,
                x.PublishedPct,
                x.DkimAlignment,
                x.SpfAlignment,
                x.RangeEndUtc,
                x.OrganizationName,
                x.NonexistentSubdomainPolicy,
                x.Testing,
                x.ReportFormat,
            })
            .FirstOrDefaultAsync(ct);

        var effective = await dmarcTask;
        var dmarc = DescribeEffective(effective, domain.Name);
        var spf = ParseSpf(await spfTask);
        var externalDestinations = await CheckExternalDestinationsAsync(domain.Name, dmarc, bypassCache, ct);

        var observed = observedRow is null
            ? null
            : new ObservedPolicyDto(
                observedRow.PublishedPolicy,
                observedRow.SubdomainPolicy,
                observedRow.PublishedPct,
                observedRow.DkimAlignment,
                observedRow.SpfAlignment,
                observedRow.RangeEndUtc,
                observedRow.OrganizationName,
                observedRow.NonexistentSubdomainPolicy,
                observedRow.Testing,
                observedRow.ReportFormat);

        // RFC 9989 removed pct and added t. A record that still publishes pct= while the
        // newest report is RFC 9990 is publishing a tag that reporter does not apply, which
        // is a record problem rather than a disagreement, so it goes with the record's issues.
        if (dmarc.Pct is not null && observed?.ReportFormat == Reports.DmarcReportFormats.Rfc9990)
        {
            dmarc = dmarc with
            {
                Issues =
                [
                    .. dmarc.Issues,
                    $"pct={dmarc.Pct} is published, but {observed.ReportedBy} reports under RFC 9990, " +
                    "where RFC 9989 removed pct and replaced it with t. Receivers on the new " +
                    "RFC apply the full policy regardless; remove pct=, and publish t=y if a " +
                    "trial run is wanted.",
                ],
            };
        }

        var inspection = new RecordInspectionDto(
            domain.Id,
            domain.Name,
            dmarc,
            spf,
            observed,
            Compare(dmarc, observed),
            externalDestinations);
        return (inspection, effective);
    }

    /// <summary>
    /// A report address outside this domain only works if that destination opts in, by
    /// publishing a DMARC record at {domain}._report._dmarc.{destination} — RFC 9990 §4,
    /// which compares organizational domains and sanctions the *._report._dmarc wildcard
    /// form; both are satisfied here for free because DNS itself resolves a wildcard
    /// answer for the queried name. Without this record, conforming receivers just never
    /// send the reports, and nothing bounces to say why.
    /// <para>
    /// Only checked when this domain publishes its own record (Status == Found). An
    /// inherited ancestor record's rua/ruf is the ancestor's authorization to verify, and
    /// which domain name the check should use in that case is a judgement call the
    /// website's checker (which has no tree walk) never had to make — porting it
    /// untested would go beyond what is actually proven correct.
    /// </para>
    /// </summary>
    private async Task<IReadOnlyList<ExternalDestinationAuthDto>> CheckExternalDestinationsAsync(
        string domainName, DnsDmarcRecordDto record, bool bypassCache, CancellationToken ct)
    {
        if (record.Status != RecordLookupStatus.Found)
        {
            return [];
        }

        var destinations = new List<string>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var value in new[] { record.Rua, record.Ruf })
        {
            if (string.IsNullOrWhiteSpace(value))
            {
                continue;
            }

            foreach (var uri in ReportUris(value))
            {
                var dest = MailtoDomain(uri);
                if (dest is not null && !RelatedDomains(dest, domainName) && seen.Add(dest))
                {
                    destinations.Add(dest);
                }
            }
        }

        if (destinations.Count == 0)
        {
            return [];
        }

        var results = new List<ExternalDestinationAuthDto>();
        foreach (var dest in destinations)
        {
            ct.ThrowIfCancellationRequested();

            var name = $"{domainName}._report._dmarc.{dest}";
            var txts = await dns.ResolveAsync(name, ct, bypassCache);

            if (txts is null)
            {
                results.Add(new ExternalDestinationAuthDto(dest, ExternalDestinationAuthStatus.LookupFailed,
                    $"The lookup for {name} failed — try again, an unverified result is not the same as a missing record."));
                continue;
            }

            var authorized = txts.Any(t => t.TrimStart().StartsWith("v=DMARC1", StringComparison.OrdinalIgnoreCase));
            results.Add(authorized
                ? new ExternalDestinationAuthDto(dest, ExternalDestinationAuthStatus.Authorized,
                    $"Found the authorization record at {name}.")
                : new ExternalDestinationAuthDto(dest, ExternalDestinationAuthStatus.NotAuthorized,
                    $"No DMARC record at {name}, so conforming receivers will not send reports to {dest}. " +
                    $"Publish a TXT record there containing v=DMARC1; or send reports to an address at {domainName} instead."));
        }

        return results;
    }

    /// <summary>Report addresses, comma-separated; may repeat with an obsolete !size suffix.</summary>
    private static IEnumerable<string> ReportUris(string value)
        => value.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

    /// <summary>The domain part of a mailto: URI, or null for anything else.</summary>
    private static string? MailtoDomain(string uri)
    {
        var trimmed = uri.Trim();
        if (!trimmed.StartsWith("mailto:", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        var address = trimmed[7..];
        var bang = address.IndexOf('!');
        if (bang >= 0)
        {
            address = address[..bang];
        }

        var at = address.LastIndexOf('@');
        return at < 0 ? null : address[(at + 1)..].Trim().TrimEnd('.').ToLowerInvariant();
    }

    /// <summary>
    /// Same domain, or one inside the other. Deliberately not a public-suffix comparison —
    /// this only decides whether to run an extra lookup, and the extra lookup is harmless
    /// when it turns out to be unnecessary.
    /// </summary>
    private static bool RelatedDomains(string a, string b)
        => string.Equals(a, b, StringComparison.OrdinalIgnoreCase)
           || a.EndsWith("." + b, StringComparison.OrdinalIgnoreCase)
           || b.EndsWith("." + a, StringComparison.OrdinalIgnoreCase);

    // --- DMARC (RFC 7489) ---


    /// <summary>
    /// Presents the effective policy as this card's DMARC record. When the policy is inherited
    /// the ancestor's record is what a receiver reads, so that is what is shown — with the
    /// "nothing published" complaint replaced by where the policy actually comes from, and the
    /// effective value substituted for the ancestor's p= so sp= is reflected.
    /// </summary>
    private static DnsDmarcRecordDto DescribeEffective(EffectiveDmarcPolicy effective, string domainName)
    {
        if (effective.Status != RecordLookupStatus.Inherited)
        {
            return effective.Record;
        }

        var issues = new List<string>
        {
            $"{domainName} publishes no DMARC record. Receivers apply {effective.InheritedFrom}'s " +
            $"policy, so this domain is effectively p={effective.Policy}. Publish a record here " +
            "only if it should differ.",
        };

        // The ancestor's own complaints are about the ancestor, except the ones that would
        // read as this domain's problem. Keep the substantive ones.
        issues.AddRange(effective.Record.Issues.Where(x => !x.StartsWith("No DMARC record", StringComparison.Ordinal)));

        return effective.Record with
        {
            Status = RecordLookupStatus.Inherited,
            Policy = effective.Policy,
            Issues = issues,
        };
    }

    /// <summary>
    /// Parses the DMARC record out of the TXT strings at _dmarc.{domain}.
    /// Null input means the lookup failed; no v=DMARC1 string means missing.
    /// Static and side-effect free so tests can feed it records directly.
    /// </summary>
    public static DnsDmarcRecordDto ParseDmarc(IReadOnlyList<string>? txts)
    {
        if (txts is null)
        {
            return new DnsDmarcRecordDto(RecordLookupStatus.LookupFailed, null, null, null, null, null, null, null, null,
                ["DNS lookup failed — could not check the record."]);
        }

        var records = txts.Where(t => t.TrimStart().StartsWith("v=DMARC1", StringComparison.OrdinalIgnoreCase)).ToList();
        if (records.Count == 0)
        {
            return new DnsDmarcRecordDto(RecordLookupStatus.Missing, null, null, null, null, null, null, null, null,
                ["No DMARC record published at _dmarc — mail receivers apply no policy."]);
        }

        var issues = new List<string>();
        if (records.Count > 1)
        {
            // RFC 7489 §6.6.3: multiple records mean DMARC processing is skipped entirely.
            issues.Add($"{records.Count} DMARC records published — receivers ignore all of them. Remove the extras.");
        }

        var raw = records[0];
        var tags = ParseTags(raw);
        issues.AddRange(SyntaxIssues(raw));

        tags.TryGetValue("p", out var policy);
        tags.TryGetValue("rua", out var rua);
        // RFC 9989 downgraded p from required to RECOMMENDED, with a specific fallback:
        // a valid rua makes a p-less record behave as p=none (reports flow, nothing
        // enforced); without one, receivers apply no DMARC processing at all. Matches
        // the same rua-format check the public checker tool uses.
        var hasValidRua = rua is not null
            && (rua.StartsWith("mailto:", StringComparison.OrdinalIgnoreCase)
                || rua.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
                || rua.StartsWith("https://", StringComparison.OrdinalIgnoreCase));
        if (policy is null)
        {
            issues.Add(hasValidRua
                ? "Record has no p= tag. Because a valid rua= address is present, receivers treat this as " +
                  "p=none — you will get reports, but nothing is enforced. Publish p= explicitly rather than " +
                  "relying on that."
                : "Record has no p= tag and no valid rua= address, so receivers apply no DMARC processing to " +
                  "this domain at all.");
        }

        if (rua is null)
        {
            issues.Add("No rua= tag — you are not receiving aggregate reports.");
        }
        else if (rua.Length == 0)
        {
            // A published but empty rua= is the worst of both: it reads as a configured
            // reporting address, it silences the warning above, and it carries none of
            // the "syntactically valid reporting URI" RFC 9989 §4.10.1 requires before a
            // receiver sends anything. Reports simply never start.
            issues.Add(
                "rua= is published with no address — receivers have nowhere to send aggregate reports, " +
                "so none arrive. Give it a mailto: or https: URI, or remove the tag.");
        }

        int? pct = null;
        if (tags.TryGetValue("pct", out var pctRaw))
        {
            if (int.TryParse(pctRaw, out var parsedPct) && parsedPct is >= 0 and <= 100)
            {
                pct = parsedPct;
            }
            else
            {
                issues.Add($"Invalid pct= value \"{pctRaw}\".");
            }
        }

        var subdomainPolicy = tags.GetValueOrDefault("sp");
        // A published sp weaker than p is a real gap, not a reporting artifact:
        // subdomains are enforced at the weaker level while the org domain is not.
        // The comparison panel deliberately never flags this, so it is raised here.
        if (PolicyStrength(subdomainPolicy) is { } spStrength
            && PolicyStrength(policy) is { } pStrength
            && spStrength < pStrength)
        {
            issues.Add(
                $"sp={subdomainPolicy} is weaker than p={policy} — subdomains are not protected at the same level.");
        }

        var testing = tags.GetValueOrDefault("t");
        if (testing is not null
            && !string.Equals(testing, "y", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(testing, "n", StringComparison.OrdinalIgnoreCase))
        {
            issues.Add($"Invalid t= value \"{testing}\" — the only legal values are y and n.");
        }

        var psd = tags.GetValueOrDefault("psd");
        if (psd is not null
            && !string.Equals(psd, "y", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(psd, "n", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(psd, "u", StringComparison.OrdinalIgnoreCase))
        {
            issues.Add($"Invalid psd= value \"{psd}\" — the only legal values are y, n and u.");
        }

        var nonExistentSubdomainPolicy = tags.GetValueOrDefault("np");
        if (nonExistentSubdomainPolicy is not null && PolicyStrength(nonExistentSubdomainPolicy) is null)
        {
            issues.Add($"Invalid np= value \"{nonExistentSubdomainPolicy}\" — must be none, quarantine or reject.");
        }

        return new DnsDmarcRecordDto(
            RecordLookupStatus.Found,
            raw,
            policy,
            subdomainPolicy,
            pct,
            rua,
            tags.GetValueOrDefault("ruf"),
            tags.GetValueOrDefault("adkim"),
            tags.GetValueOrDefault("aspf"),
            issues,
            testing,
            psd,
            nonExistentSubdomainPolicy);
    }

    /// <summary>none &lt; quarantine &lt; reject; null for anything unrecognized.</summary>
    private static int? PolicyStrength(string? policy) => policy?.Trim().ToLowerInvariant() switch
    {
        "none" => 0,
        "quarantine" => 1,
        "reject" => 2,
        _ => null,
    };

    private static Dictionary<string, string> ParseTags(string record)
    {
        var tags = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var part in record.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var eq = part.IndexOf('=');
            if (eq <= 0)
            {
                continue;
            }

            var key = part[..eq].Trim();
            // Deliberately lenient: first occurrence wins and case is ignored, so the
            // panel still has something to show for a record a receiver would reject.
            // What a receiver actually does with those records is reported instead, by
            // SyntaxIssues below — reading them leniently and saying nothing is what
            // would mislead.
            tags.TryAdd(key, part[(eq + 1)..].Trim());
        }

        return tags;
    }

    /// <summary>
    /// The tag names RFC 9989 §9.3 registers, in the spelling it registers them in.
    /// </summary>
    private static readonly string[] RegisteredDmarcTags =
        ["adkim", "aspf", "fo", "np", "p", "pct", "psd", "rf", "ri", "rua", "ruf", "sp", "t", "v"];

    /// <summary>
    /// What the tag-value syntax itself rejects, as opposed to what an individual tag
    /// value means. DMARC Policy Records "follow the extensible 'tag-value' syntax for
    /// DNS-based key records defined in DKIM" (RFC 9989 §4.7), and RFC 6376 §3.2 is
    /// strict about two things this parser is deliberately lenient about: "Tags MUST be
    /// interpreted in a case-sensitive manner", and "Tags with duplicate names MUST NOT
    /// occur within a single tag-list; if a tag name does occur more than once, the
    /// entire tag-list is invalid."
    ///
    /// <para>
    /// Both are silent in production and expensive: <c>RUA=</c> looks like a reporting
    /// address in a zone file and is not one to any receiver, so the reports never start
    /// and nothing says why.
    /// </para>
    /// </summary>
    private static List<string> SyntaxIssues(string record)
    {
        var issues = new List<string>();
        var seen = new List<string>();

        foreach (var part in record.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var eq = part.IndexOf('=');
            if (eq <= 0)
            {
                issues.Add($"\"{part}\" is not a name=value tag — receivers discard it.");
                continue;
            }

            var name = part[..eq].Trim();
            var value = part[(eq + 1)..].Trim();

            // "This tag MUST be the first tag in the list. The tag value is case
            // sensitive, and the only possible value is 'DMARC1'... then the entire
            // record MUST be ignored" (RFC 9989 §4.7). Our own lookup matches the
            // version prefix loosely so that such a record is found and explained
            // rather than reported as no record at all.
            //
            // Case counts on both halves of this tag, and for the same reason: a receiver
            // looking for a first tag spelled "v" with the value "DMARC1" finds neither
            // V=DMARC1 nor v=dmarc1, so in both cases the version tag is absent and the
            // whole record goes with it. That consequence is specific enough to say here,
            // and to say instead of the generic mis-cased-tag line below — "receivers
            // ignore this tag entirely" badly understates losing the record.
            if (seen.Count == 0
                && string.Equals(name, "v", StringComparison.OrdinalIgnoreCase)
                && (name != "v" || value != "DMARC1"))
            {
                issues.Add(
                    $"{name}={value} is not v=DMARC1 — receivers ignore the entire record, so no policy " +
                    "applies and no reports are sent.");
                seen.Add(name);
                continue;
            }

            if (seen.Contains(name, StringComparer.Ordinal))
            {
                issues.Add(
                    $"{name}= appears more than once, which makes the whole record invalid — " +
                    "receivers apply no DMARC policy at all. Keep one of them.");
            }

            seen.Add(name);

            if (RegisteredDmarcTags.Contains(name, StringComparer.Ordinal)
                || !RegisteredDmarcTags.Contains(name, StringComparer.OrdinalIgnoreCase))
            {
                // Correctly spelled, or a tag we have never heard of — and unknown tags
                // "MUST be ignored" (RFC 9989 §4.8), so they are harmless.
                continue;
            }

            var registered = RegisteredDmarcTags.First(t => string.Equals(t, name, StringComparison.OrdinalIgnoreCase));
            issues.Add(
                $"{name}= is not {registered}= — DMARC tag names are case-sensitive, so receivers " +
                $"ignore this tag entirely. Republish it as {registered}=.");
        }

        return issues;
    }

    // --- SPF (RFC 7208) ---

    /// <summary>
    /// Parses the SPF record(s) out of a domain's TXT strings, counting
    /// DNS-costing mechanisms against the RFC 7208 limit of 10. More than one
    /// v=spf1 record is itself a permerror-level issue and is flagged.
    /// </summary>
    public static DnsSpfRecordDto ParseSpf(IReadOnlyList<string>? txts)
    {
        if (txts is null)
        {
            return new DnsSpfRecordDto(RecordLookupStatus.LookupFailed, null, 0, 0, null,
                ["DNS lookup failed — could not check the record."]);
        }

        var records = txts.Where(t => t.TrimStart().StartsWith("v=spf1", StringComparison.OrdinalIgnoreCase)).ToList();
        if (records.Count == 0)
        {
            return new DnsSpfRecordDto(RecordLookupStatus.Missing, null, 0, 0, null,
                ["No SPF record published — receivers cannot verify your sending servers."]);
        }

        var issues = new List<string>();
        if (records.Count > 1)
        {
            // RFC 7208 §3.2: more than one record is a permerror.
            issues.Add($"{records.Count} SPF records published — this is a permerror; merge them into one.");
        }

        var raw = records[0];
        var lookups = 0;
        string? allQualifier = null;

        foreach (var term in raw.Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).Skip(1))
        {
            var mechanism = term.TrimStart('+', '-', '~', '?');
            if (mechanism.StartsWith("include:", StringComparison.OrdinalIgnoreCase) ||
                mechanism.StartsWith("redirect=", StringComparison.OrdinalIgnoreCase) ||
                mechanism.StartsWith("exists:", StringComparison.OrdinalIgnoreCase) ||
                mechanism is "a" or "mx" or "ptr" ||
                mechanism.StartsWith("a:", StringComparison.OrdinalIgnoreCase) ||
                mechanism.StartsWith("mx:", StringComparison.OrdinalIgnoreCase) ||
                mechanism.StartsWith("ptr:", StringComparison.OrdinalIgnoreCase))
            {
                lookups++;
            }

            if (mechanism.Equals("all", StringComparison.OrdinalIgnoreCase))
            {
                allQualifier = term.Length == 3 ? "+" : term[..1];
            }
        }

        if (allQualifier is null)
        {
            issues.Add("Record has no all mechanism — unlisted senders get a neutral result.");
        }
        else if (allQualifier == "+")
        {
            issues.Add("+all authorizes every server on the internet — replace it with -all or ~all.");
        }

        if (lookups > 10)
        {
            issues.Add($"{lookups} top-level DNS-lookup mechanisms — over the RFC 7208 limit of 10 (permerror). Includes may add more.");
        }

        return new DnsSpfRecordDto(RecordLookupStatus.Found, raw, records.Count, lookups, allQualifier, issues);
    }

    // --- Published (DNS) vs observed (reports) ---

    private static IReadOnlyList<RecordComparisonDto> Compare(DnsDmarcRecordDto dmarc, ObservedPolicyDto? observed)
    {
        if (observed is null || dmarc.Status != RecordLookupStatus.Found)
        {
            return [];
        }

        return
        [
            new RecordComparisonDto("p", dmarc.Policy, observed.Policy,
                Verdict(string.Equals(dmarc.Policy, observed.Policy, StringComparison.OrdinalIgnoreCase))),
            CompareSubdomainPolicy(dmarc, observed),
            ComparePct(dmarc, observed),
            new RecordComparisonDto("adkim", dmarc.DkimAlignment ?? "r", NormalizeAlignment(observed.DkimAlignment),
                Verdict(AlignmentMatches(dmarc.DkimAlignment, observed.DkimAlignment))),
            new RecordComparisonDto("aspf", dmarc.SpfAlignment ?? "r", NormalizeAlignment(observed.SpfAlignment),
                Verdict(AlignmentMatches(dmarc.SpfAlignment, observed.SpfAlignment))),
            CompareNonexistentSubdomainPolicy(dmarc, observed),
            CompareTesting(dmarc, observed),
        ];
    }

    /// <summary>
    /// pct defaults to 100 in DNS (RFC 7489 §6.3), so an unpublished tag still compares.
    /// An unreported one does not: RFC 9990 removed pct from the report, so every
    /// conformant RFC 9990 report sends none, and comparing against an invented 100 would
    /// read a pct=50 record as a disagreement with a reporter that said nothing.
    /// </summary>
    private static RecordComparisonDto ComparePct(DnsDmarcRecordDto dmarc, ObservedPolicyDto observed)
    {
        var publishedPct = dmarc.Pct ?? 100;

        if (observed.Pct is null)
        {
            return new RecordComparisonDto("pct", publishedPct.ToString(), null,
                RecordComparisonStatus.NotReported,
                $"{observed.ReportedBy} sent no pct value — RFC 9990 reports do not carry one.");
        }

        return new RecordComparisonDto("pct", publishedPct.ToString(), observed.Pct.Value.ToString(),
            Verdict(publishedPct == observed.Pct.Value));
    }

    /// <summary>
    /// np follows sp's rule: not published means derived — from sp, and failing that from p
    /// (RFC 9989 §5.3) — so there is nothing a reporter can contradict. Not sent is
    /// "not reported", except on a row stored before np was recorded, where it is not known.
    /// </summary>
    private static RecordComparisonDto CompareNonexistentSubdomainPolicy(DnsDmarcRecordDto dmarc, ObservedPolicyDto observed)
    {
        if (dmarc.NonExistentSubdomainPolicy is null)
        {
            var (inheritedFrom, inherited) = dmarc.SubdomainPolicy is null
                ? ("p", dmarc.Policy ?? "none")
                : ("sp", dmarc.SubdomainPolicy);
            return new RecordComparisonDto("np", null, observed.NonexistentSubdomainPolicy,
                RecordComparisonStatus.Inherited,
                $"Not published — non-existent subdomains inherit {inheritedFrom}={inherited}.");
        }

        if (observed.NonexistentSubdomainPolicy is null)
        {
            return new RecordComparisonDto("np", dmarc.NonExistentSubdomainPolicy, null,
                RecordComparisonStatus.NotReported,
                observed.ReportFormat is null
                    ? $"{observed.ReportedBy}'s last report was stored before np was recorded."
                    : $"{observed.ReportedBy} sent no np value in its last report.");
        }

        return new RecordComparisonDto("np", dmarc.NonExistentSubdomainPolicy, observed.NonexistentSubdomainPolicy,
            Verdict(string.Equals(dmarc.NonExistentSubdomainPolicy, observed.NonexistentSubdomainPolicy, StringComparison.OrdinalIgnoreCase)));
    }

    /// <summary>
    /// t has a fixed default (n, RFC 9989 §5.3), so an unpublished tag compares as n. Not
    /// sent is the norm rather than the exception: no RFC 7489 report carries a testing flag,
    /// so the note says which it was, and a row stored before it was recorded says that.
    /// </summary>
    private static RecordComparisonDto CompareTesting(DnsDmarcRecordDto dmarc, ObservedPolicyDto observed)
    {
        var published = (dmarc.Testing ?? "n").ToLowerInvariant();

        if (observed.Testing is null)
        {
            var note = observed.ReportFormat switch
            {
                null => $"{observed.ReportedBy}'s last report was stored before testing was recorded.",
                Reports.DmarcReportFormats.Rfc7489 => $"{observed.ReportedBy}'s last report is RFC 7489, which carries no testing flag.",
                _ => $"{observed.ReportedBy} sent no testing value in its last report.",
            };
            return new RecordComparisonDto("t", published, null, RecordComparisonStatus.NotReported, note);
        }

        var reported = observed.Testing.Value ? "y" : "n";
        return new RecordComparisonDto("t", published, reported, Verdict(published == reported));
    }

    /// <summary>
    /// sp cannot be compared like the other tags. When DNS publishes no sp, RFC 7489
    /// §6.3 makes the subdomain policy p by derivation — the published record is
    /// authoritative and there is nothing a reporter can contradict. Reporters
    /// disagree here anyway: for one domain we see eight orgs echo sp=reject and six
    /// echo sp=none for the same record, because the aggregate-report XSD defaults sp
    /// to "none". Flagging that as a difference blames the customer for a reporter's
    /// quirk, so only an explicitly published sp is ever compared.
    /// </summary>
    private static RecordComparisonDto CompareSubdomainPolicy(DnsDmarcRecordDto dmarc, ObservedPolicyDto observed)
    {
        if (dmarc.SubdomainPolicy is null)
        {
            return new RecordComparisonDto("sp", null, observed.SubdomainPolicy,
                RecordComparisonStatus.Inherited,
                $"Not published — subdomains inherit p={dmarc.Policy ?? "none"}.");
        }

        if (observed.SubdomainPolicy is null)
        {
            return new RecordComparisonDto("sp", dmarc.SubdomainPolicy, null,
                RecordComparisonStatus.NotReported,
                $"{observed.ReportedBy} sent no sp value in its last report.");
        }

        return new RecordComparisonDto("sp", dmarc.SubdomainPolicy, observed.SubdomainPolicy,
            Verdict(string.Equals(dmarc.SubdomainPolicy, observed.SubdomainPolicy, StringComparison.OrdinalIgnoreCase)));
    }

    private static string Verdict(bool matches)
        => matches ? RecordComparisonStatus.Match : RecordComparisonStatus.Differs;

    // DNS uses r/s; reports store relaxed/strict. Compare on the single-letter form.
    private static string NormalizeAlignment(string value)
        => value.StartsWith('s') ? "s" : "r";

    private static bool AlignmentMatches(string? published, string observed)
        => string.Equals(published ?? "r", NormalizeAlignment(observed), StringComparison.OrdinalIgnoreCase);
}
