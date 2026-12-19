import type { Source } from './types.js'

/** Both trackers keep files behind authentication; the page opens them through MAGI's proxy route. */
const PROXY = (source: Source) => `/api/tickets/${source}/file?url=`
const JIRA_FILES = '/rest/api/3/attachment/content/'

/** True only for the tracker's own file host (exact match, https); for Jira also the attachment content path. */
export function isTrackerFile(url: string, source: Source, fileHost: string): boolean {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.protocol !== 'https:' || u.hostname !== fileHost || u.username || u.password || (u.port && u.port !== '443')) return false
  return source === 'linear' || (u.pathname.startsWith(JIRA_FILES) && /^\d+$/.test(u.pathname.slice(JIRA_FILES.length)))
}

/** Rewrites Markdown link targets that are the tracker's own files into MAGI proxy paths. */
export function toProxy(md: string, source: Source, fileHost: string): string {
  return md.replace(/\]\((https:\/\/[^)\s]+)\)/g, (all, url: string) => (isTrackerFile(url, source, fileHost) ? `](${PROXY(source)}${encodeURIComponent(url)})` : all))
}

/** Turns MAGI proxy paths back into the tracker URLs, before Markdown goes to the tracker. */
export function fromProxy(md: string): string {
  return md.replace(/\/api\/tickets\/(?:linear|jira)\/file\?url=([^)\s]+)/g, (all, enc: string) => {
    try {
      return decodeURIComponent(enc)
    } catch {
      return all
    }
  })
}
