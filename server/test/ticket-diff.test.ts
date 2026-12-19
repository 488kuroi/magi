// Spec 2026-12-08-requirements-watcher: the requirements snapshot compared with the Ticket now, field by field, the description line by line.
import { describe, expect, test } from 'vitest'
import { changedFields, diffText, sameSnapshot, snapshotDiff } from '../src/tickets/diff.js'

const A = { title: 'Export the report', md: 'Intro\n## Acceptance criteria\n- CSV export\n- monthly\nfooter 1\nfooter 2\nfooter 3\nfooter 4', files: [{ name: 'mockup.png', url: 'https://x/1' }] }

describe('snapshotDiff', () => {
  test('identical snapshots: no difference', () => {
    expect(snapshotDiff(A, structuredClone(A))).toBeNull()
    expect(sameSnapshot(A, structuredClone(A))).toBe(true)
  })

  test('the description is compared line by line, with two lines of context and gaps', () => {
    const d = snapshotDiff(A, { ...A, md: A.md.replace('- CSV export', '- CSV and XLSX export') })!
    expect(d.title).toBeUndefined()
    expect(d.files).toBeUndefined()
    expect(d.md).toEqual([
      { op: ' ', text: 'Intro' },
      { op: ' ', text: '## Acceptance criteria' },
      { op: '-', text: '- CSV export' },
      { op: '+', text: '- CSV and XLSX export' },
      { op: ' ', text: '- monthly' },
      { op: ' ', text: 'footer 1' },
      { op: '…', text: '' },
    ])
    expect(changedFields(d)).toEqual(['description'])
  })

  test('title and attachments (by name and link) are their own fields', () => {
    const d = snapshotDiff(A, { ...A, title: 'Export reports', files: [{ name: 'mockup.png', url: 'https://x/2' }, { name: 'spec.pdf', url: 'https://x/3' }] })!
    expect(d.title).toEqual({ from: 'Export the report', to: 'Export reports' })
    expect(d.files).toEqual({ added: [{ name: 'mockup.png', url: 'https://x/2' }, { name: 'spec.pdf', url: 'https://x/3' }], removed: [{ name: 'mockup.png', url: 'https://x/1' }] })
    expect(d.md).toBeUndefined()
    expect(changedFields(d)).toEqual(['title', 'attachments'])
  })

  test('the raw text the Magi read holds the old and the new lines, by field', () => {
    const d = snapshotDiff(A, { ...A, title: 'T2', md: A.md.replace('- monthly', '- weekly'), files: [] })!
    const t = diffText(d)
    expect(t).toContain('Title:\n- Export the report\n+ T2')
    expect(t).toContain('Description:')
    expect(t).toContain('- - monthly\n+ - weekly')
    expect(t).toContain('Attachments:\n- mockup.png: https://x/1')
  })
})

describe('a restart during the Ticket review', () => {
  test('a review with no turn-end after it is a cut-off turn, as a user message is', async () => {
    const { leftOpen } = await import('../src/hub.js')
    const ev = (seq: number, type: string) => ({ seq, at: '', type })
    expect(leftOpen([ev(1, 'user'), ev(2, 'turn-end'), ev(3, 'ticket-review')]).unfinished).toBe(true)
    expect(leftOpen([ev(1, 'ticket-review'), ev(2, 'turn-end')]).unfinished).toBe(false)
  })
})
