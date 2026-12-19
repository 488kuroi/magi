import type { AdfDoc, AdfNode } from '../connectors/adf.js'

/**
 * Jira keeps an image inside text as a Media Services id, not as the attachment id. The only known way from an
 * attachment to its media id is undocumented: the attachment's content URL redirects to `…/file/<uuid>/…`
 * (research/jira-inline-images-in-comments.md). These helpers are pure; the tracker does the HTTP.
 */

export interface MediaInfo {
  id: string
  width: number | null
  height: number | null
}

/** The media id in a content redirect's Location, or null. */
export function mediaIdFromLocation(loc: string | null): string | null {
  return (loc && /\/file\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i.exec(loc)?.[1]) || null
}

/** Media id → the attachment's URL. Identical files share one media id; the first attachment wins. */
export function hrefByMedia(attachments: Array<{ id: string; mediaId: string | null }>, hrefOf: (attachmentId: string) => string): (mediaId: string) => string | null {
  const map = new Map<string, string>()
  for (const a of attachments) if (a.mediaId && !map.has(a.mediaId)) map.set(a.mediaId, hrefOf(a.id))
  return (mediaId) => map.get(mediaId) ?? null
}

type Attrs = Record<string, unknown>
const isNode = (n: unknown): n is AdfNode => !!n && typeof n === 'object'

/** Layout of each image in a document Jira already holds, by media id. */
function previousAttrs(previous: unknown): Map<string, { single: Attrs; media: Attrs }> {
  const out = new Map<string, { single: Attrs; media: Attrs }>()
  const walk = (n: unknown) => {
    if (!isNode(n)) return
    if (n.type === 'mediaSingle') {
      const media = n.content?.find((c) => c?.type === 'media')
      const id = media?.attrs?.id
      if (typeof id === 'string' && id && !out.has(id)) out.set(id, { single: { ...(n.attrs ?? {}) }, media: { ...media!.attrs } })
    }
    if (Array.isArray(n.content)) n.content.forEach(walk)
  }
  walk(previous)
  return out
}

/**
 * Fills every image written by markdownToAdf (media with `__ref`): its media id and pixel size, or — when an image
 * is already in `previous` — that image's layout and size. An image whose media id cannot be found is written as a
 * plain link to the attachment and named in `linked`. No `__ref` is left in the result.
 */
export async function resolveMedia(
  doc: AdfDoc,
  info: (ref: string) => Promise<MediaInfo | null>,
  hrefOf: (ref: string) => string,
  previous?: unknown,
): Promise<{ doc: AdfDoc; linked: string[] }> {
  const prev = previousAttrs(previous)
  const linked: string[] = []

  const fix = async (n: AdfNode): Promise<AdfNode> => {
    if (n.type === 'mediaSingle') {
      const media = n.content?.find((c) => c?.type === 'media')
      const ref = media?.attrs?.__ref
      if (typeof ref === 'string') {
        const { __ref: _drop, ...attrs } = media!.attrs as Attrs
        const alt = typeof attrs.alt === 'string' && attrs.alt ? attrs.alt : 'image'
        const found = await info(ref).catch(() => null)
        if (!found) {
          linked.push(alt)
          return { type: 'paragraph', content: [{ type: 'text', text: alt, marks: [{ type: 'link', attrs: { href: hrefOf(ref) } }] }] }
        }
        const old = prev.get(found.id)
        // An image already in the text keeps every attr Jira gave it (its own editor adds collection, localId…); only alt follows the Markdown.
        if (old) return { type: 'mediaSingle', attrs: old.single, content: [{ type: 'media', attrs: { ...old.media, alt: attrs.alt } }] }
        const { width, height } = found
        return {
          type: 'mediaSingle',
          attrs: { ...(n.attrs ?? { layout: 'center' }) },
          content: [{ type: 'media', attrs: { ...attrs, id: found.id, ...(typeof width === 'number' ? { width } : {}), ...(typeof height === 'number' ? { height } : {}) } }],
        }
      }
    }
    if (Array.isArray(n.content)) return { ...n, content: await each(n.content) }
    return n
  }
  // One at a time, so `linked` follows the text order.
  const each = async (nodes: AdfNode[]) => {
    const out: AdfNode[] = []
    for (const c of nodes) out.push(isNode(c) ? await fix(c) : c)
    return out
  }

  const content = await each(doc.content)
  return { doc: { ...doc, content }, linked }
}
