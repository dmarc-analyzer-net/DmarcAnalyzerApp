import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { RecordInspection } from '@/lib/analytics'

// Mocked because this test is about the card's Recheck button — who sees it, what it
// calls, and that the fresh answer replaces the cached one — not the network or session.
const auth = vi.hoisted(() => ({ role: 'agency_admin' }))
vi.mock('@/lib/api', () => ({
  fetchJson: vi.fn(),
  ApiError: class extends Error {},
}))
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({
    status: 'authenticated',
    user: { id: 'u1', email: 'user@agency.tld', displayName: 'User', role: auth.role },
    login: vi.fn(),
    logout: vi.fn(),
  }),
}))

import { fetchJson } from '@/lib/api'
import { RecordInspectionCard } from '@/pages/DomainDetailPage'

function inspection(status: 'found' | 'missing'): RecordInspection {
  const found = status === 'found'
  return {
    domainId: 'd1',
    name: 'acme.example',
    dmarc: {
      status,
      raw: found ? 'v=DMARC1; p=none' : null,
      policy: found ? 'none' : null,
      subdomainPolicy: null,
      pct: null,
      rua: null,
      ruf: null,
      dkimAlignment: null,
      spfAlignment: null,
      issues: found ? [] : ['No DMARC record published at _dmarc — mail receivers apply no policy.'],
      testing: null,
      publicSuffixDomain: null,
      nonExistentSubdomainPolicy: null,
    },
    spf: {
      status,
      raw: found ? 'v=spf1 -all' : null,
      recordCount: found ? 1 : 0,
      lookupMechanisms: 0,
      allQualifier: found ? '-' : null,
      issues: [],
    },
    observed: null,
    comparison: [],
    externalDestinations: [],
  }
}

const fetchMock = vi.mocked(fetchJson)

describe('RecordInspectionCard recheck', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    auth.role = 'agency_admin'
  })

  it('posts to the recheck endpoint and shows the fresh answer', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).endsWith('/records/recheck') ? inspection('found') : inspection('missing'),
    )

    const onRechecked = vi.fn()
    render(<RecordInspectionCard domainId="d1" onRechecked={onRechecked} />)
    expect(await screen.findAllByText('Missing')).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: /recheck now/i }))

    expect(await screen.findByText('v=DMARC1; p=none')).toBeInTheDocument()
    expect(screen.queryByText('Missing')).not.toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/analytics/domains/d1/records/recheck', { method: 'POST' })
    // The page reloads its header and enforcement card from this, so they agree with the card.
    expect(onRechecked).toHaveBeenCalledOnce()
  })

  it('shows the error and keeps the button usable when the recheck fails', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('/records/recheck')) {
        throw new Error('Recheck failed: 500')
      }
      return inspection('missing')
    })

    const onRechecked = vi.fn()
    render(<RecordInspectionCard domainId="d1" onRechecked={onRechecked} />)
    await screen.findAllByText('Missing')
    fireEvent.click(screen.getByRole('button', { name: /recheck now/i }))

    expect(await screen.findByText('Recheck failed: 500')).toBeInTheDocument()
    expect(onRechecked).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: /recheck now/i })).toBeEnabled())
  })

  it('recovers from a failed first load', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('/records/recheck')) return inspection('found')
      throw new Error('Failed to inspect records: 502')
    })

    render(<RecordInspectionCard domainId="d1" />)
    expect(await screen.findByText('Failed to inspect records: 502')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /recheck now/i }))

    expect(await screen.findByText('v=DMARC1; p=none')).toBeInTheDocument()
    expect(screen.queryByText('Failed to inspect records: 502')).not.toBeInTheDocument()
  })

  it('does not put a late answer for the previous domain on the next one', async () => {
    let finishRecheck: (value: RecordInspection) => void = () => {}
    fetchMock.mockImplementation((url) => {
      if (String(url).endsWith('/records/recheck')) {
        return new Promise<RecordInspection>((resolve) => {
          finishRecheck = resolve
        })
      }
      const id = String(url).split('/')[5]
      return Promise.resolve({ ...inspection('missing'), domainId: id, name: `${id}.example` })
    })

    const { rerender } = render(<RecordInspectionCard domainId="d1" />)
    await screen.findAllByText('Missing')
    fireEvent.click(screen.getByRole('button', { name: /recheck now/i }))

    rerender(<RecordInspectionCard domainId="d2" />)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/v1/analytics/domains/d2/records'))
    await screen.findAllByText('Missing')

    finishRecheck({ ...inspection('found'), domainId: 'd1' })
    await waitFor(() => expect(screen.getByRole('button', { name: /recheck now/i })).toBeEnabled())
    expect(screen.queryByText('v=DMARC1; p=none')).not.toBeInTheDocument()
    expect(screen.getAllByText('Missing')).toHaveLength(2)
  })

  it('is not offered to a client viewer', async () => {
    auth.role = 'client_viewer'
    fetchMock.mockResolvedValue(inspection('missing'))

    render(<RecordInspectionCard domainId="d1" />)
    await screen.findAllByText('Missing')

    expect(screen.queryByRole('button', { name: /recheck now/i })).not.toBeInTheDocument()
  })
})
