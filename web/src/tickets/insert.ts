/** Putting files into Ticket text at the cursor: each one is its own paragraph (spec 2026-11-15). */

const TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const EXT = /\.(png|jpe?g|gif|webp)$/i

/** Same rule as the server's isImage: PNG, JPEG, GIF or WebP, by type or, when the type is empty, by extension. */
export function isImageFile(f: { name: string; type: string }): boolean {
  const type = f.type.split(';')[0]!.trim().toLowerCase()
  return type ? TYPES.has(type) : EXT.test(f.name)
}

const lead = (before: string) => (!before || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n')
const trail = (after: string) => (after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n')

/** Replaces text[start, end) with the snippet, with a blank line before and after it; the cursor lands after that blank line. */
export function insertBlock(text: string, start: number, end: number, snippet: string): { text: string; cursor: number } {
  let before = text.slice(0, start)
  let after = text.slice(end)
  // Blank lines already around the cursor are reused, not stacked.
  before = before.replace(/\n{3,}$/, '\n\n')
  after = after.replace(/^\n{3,}/, '\n\n')
  const head = before + lead(before) + snippet + trail(after)
  // The cursor goes past the blank line, ready for the next paragraph.
  return { text: head + after, cursor: head.length + /^\n*/.exec(after)![0].length }
}

/** Shown while a file uploads; the number keeps two uploads of the same name apart. Not a loadable image. */
export function placeholderFor(name: string, n: number): string {
  return `![Uploading ${name.replace(/[\\[\]]/g, '\\$&')}…](#upload-${n})`
}

/** Puts the uploaded Markdown where the placeholder is, or (null) removes it with the blank lines it brought. */
export function swap(text: string, placeholder: string, md: string | null): string {
  const at = text.indexOf(placeholder)
  if (at < 0) return text
  if (md !== null) return text.slice(0, at) + md + text.slice(at + placeholder.length)
  const before = text.slice(0, at).replace(/\n+$/, '')
  const after = text.slice(at + placeholder.length).replace(/^\n+/, '')
  return before && after ? `${before}\n\n${after}` : before + after
}
