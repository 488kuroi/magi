import { describe, expect, test } from 'vitest'
import { fromProxy, isTrackerFile, toProxy } from '../src/tickets/links.js'

const LIN = 'uploads.linear.app'
const JIRA = 'me.atlassian.net'

describe('tracker file links', () => {
  test('toProxy rewrites Linear upload links and leaves other links', () => {
    const md = 'see ![shot](https://uploads.linear.app/a/b.png) and [site](https://example.com/x)'
    expect(toProxy(md, 'linear', LIN)).toBe(
      `see ![shot](/api/tickets/linear/file?url=${encodeURIComponent('https://uploads.linear.app/a/b.png')}) and [site](https://example.com/x)`,
    )
  })

  test('toProxy rewrites Jira attachment content links of its own site only', () => {
    const own = 'https://me.atlassian.net/rest/api/3/attachment/content/10001'
    const other = 'https://other.atlassian.net/rest/api/3/attachment/content/10001'
    const out = toProxy(`[a](${own}) [b](${other})`, 'jira', JIRA)
    expect(out).toBe(`[a](/api/tickets/jira/file?url=${encodeURIComponent(own)}) [b](${other})`)
  })

  test('fromProxy reverses toProxy', () => {
    const md = 'x [f](https://uploads.linear.app/a/b%20c.pdf) y ![i](https://uploads.linear.app/z.png)'
    expect(fromProxy(toProxy(md, 'linear', LIN))).toBe(md)
  })

  test('isTrackerFile matches the host exactly', () => {
    expect(isTrackerFile('https://uploads.linear.app/a/b.png', 'linear', LIN)).toBe(true)
    expect(isTrackerFile('https://uploads.linear.app.evil.com/x', 'linear', LIN)).toBe(false)
    expect(isTrackerFile('https://evil.com/uploads.linear.app/x', 'linear', LIN)).toBe(false)
    expect(isTrackerFile('http://uploads.linear.app/a', 'linear', LIN)).toBe(false)
    expect(isTrackerFile('not a url', 'linear', LIN)).toBe(false)
  })

  test('a Jira file must be on the site and under the attachment content path', () => {
    expect(isTrackerFile('https://me.atlassian.net/rest/api/3/attachment/content/1', 'jira', JIRA)).toBe(true)
    expect(isTrackerFile('https://other.atlassian.net/rest/api/3/attachment/content/1', 'jira', JIRA)).toBe(false)
    expect(isTrackerFile('https://me.atlassian.net/rest/api/3/myself', 'jira', JIRA)).toBe(false)
    expect(isTrackerFile('https://me.atlassian.net/rest/api/3/attachment/content/../../myself', 'jira', JIRA)).toBe(false)
  })
})
