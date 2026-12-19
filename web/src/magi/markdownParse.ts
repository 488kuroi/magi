/** A small Markdown subset for the console and the Tickets page: tables, lists, bold, italic, code and safe links. */
/** `kids`: a bold or italic text holding a link, as text and links (W-15); absent when it holds none. */
export type Inline = { t: 'text' | 'code'; v: string } | { t: 'b' | 'i'; v: string; kids?: Inline[] } | { t: 'a' | 'img'; v: string; href: string }
export type Block =
  | { t: 'p'; lines: Inline[][] }
  | { t: 'quote'; lines: Inline[][] }
  | { t: 'list'; ordered: boolean; items: Inline[][] }
  | { t: 'table'; head: Inline[][]; rows: Inline[][][] }
  | { t: 'pre'; v: string }

const BULLET = /^\s*[-*+]\s+(.*)$/
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/
const SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/
const WORD = /[\p{L}\p{N}]/u
/** A backslash before one of these shows the character itself (how Jira text is written so it reads back the same). */
const ESCAPABLE = /[\\`*_[\]()|#>!.+-]/
const unescape = (s: string) => s.replace(/\\([\\`*_[\]()|#>!.+-])/g, '$1')

/** Only web links and MAGI's own attachment proxy become links; any other target (javascript:, data:, …) stays text. */
const safeHref = (href: string) => /^https?:\/\//i.test(href) || href.startsWith('/api/tickets/')
/** Images load only from MAGI's proxy or a local preview, so text cannot make the browser call another host. */
const imageHref = (href: string) => href.startsWith('/api/tickets/') || href.startsWith('blob:')

/** Every link opens in a new tab, and the opened page gets no handle on MAGI's page nor its address (quick fix Q5). */
export const LINK_ATTRS = { target: '_blank', rel: 'noopener noreferrer' } as const

/**
 * A bare http(s) URL at s[i] (quick fix Q5), or null. Not right after a letter, digit or URL character (`blob:http://…`,
 * `javascript://https://…` stay text) nor as the target of an escaped `\[x\](…)`; trailing punctuation and an unbalanced closing bracket stay text. Code is never scanned.
 */
function bareUrl(s: string, i: number): string | null {
  if (!/^https?:\/\/[^\s/]/i.test(s.slice(i, i + 9))) return null
  const before = s[i - 1] ?? ' '
  // `](` before it: the target of link syntax that was escaped or refused, kept as the text it was written as.
  if (WORD.test(before) || /[:/.\-@\\]/.test(before) || s.slice(i - 2, i) === '](') return null
  let url = /^[^\s<>"'`]+/.exec(s.slice(i))![0]
  const count = (c: string) => url.split(c).length - 1
  for (;;) {
    const last = url[url.length - 1]
    if ('.,;:!?*_\''.includes(last)) url = url.slice(0, -1)
    else if (last === ')' && count(')') > count('(')) url = url.slice(0, -1)
    else if (last === ']' && count(']') > count('[')) url = url.slice(0, -1)
    else break
  }
  return /^https?:\/\/[^/]/i.test(url) ? url : null
}

/** `[label](href)` or `![alt](href)` at s[i], with balanced brackets and parentheses. */
function link(s: string, i: number): { v: string; href: string; end: number; img: boolean } | null {
  const open = s[i] === '!' ? i + 1 : i
  if (s[open] !== '[') return null
  let depth = 0
  let close = -1
  for (let k = open; k < s.length; k++) {
    if (s[k] === '\\') {
      k++
      continue
    }
    if (s[k] === '[') depth++
    else if (s[k] === ']' && --depth === 0) {
      close = k
      break
    }
  }
  if (close < 0 || s[close + 1] !== '(') return null
  depth = 0
  for (let k = close + 1; k < s.length; k++) {
    if (s[k] === '(') depth++
    else if (s[k] === ')' && --depth === 0) {
      const href = s.slice(close + 2, k).trim()
      const img = s[i] === '!' && imageHref(href)
      if (!img && !safeHref(href)) return null
      const v = unescape(s.slice(open + 1, close)).replace(/\*\*|`/g, '').replace(/(^|\s)[_*]|[_*](\s|$)/g, '$1$2').trim()
      return { v: v || (s[i] === '!' ? 'image' : href), href, end: k + 1, img }
    }
  }
  return null
}

/** The links (`[label](href)` or a bare URL) in a bold or italic text; the rest stays text. */
function linksOf(s: string): Inline[] {
  const out: Inline[] = []
  const text = (v: string) => {
    const last = out[out.length - 1]
    if (last?.t === 'text') last.v += v
    else out.push({ t: 'text', v })
  }
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (c === '\\' && i + 1 < s.length && ESCAPABLE.test(s[i + 1])) {
      text(s[i + 1])
      i += 2
      continue
    }
    const l = c === '[' ? link(s, i) : null
    if (l) {
      out.push({ t: 'a', v: l.v, href: l.href })
      i = l.end
      continue
    }
    const url = c === 'h' || c === 'H' ? bareUrl(s, i) : null
    if (url) {
      out.push({ t: 'a', v: url, href: url })
      i += url.length
      continue
    }
    text(c)
    i++
  }
  return out
}

/** A bold or italic part; its links are parsed too (W-15: a URL in bold was not linked). */
function styled(t: 'b' | 'i', raw: string): Inline {
  const kids = linksOf(raw)
  return kids.some((k) => k.t === 'a') ? { t, v: unescape(raw), kids } : { t, v: unescape(raw) }
}

export function parseInline(s: string): Inline[] {
  const out: Inline[] = []
  const push = (p: Inline) => {
    if (!p.v) return
    const last = out[out.length - 1]
    if (p.t === 'text' && last?.t === 'text') last.v += p.v
    else out.push(p)
  }
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (c === '\\' && i + 1 < s.length && ESCAPABLE.test(s[i + 1])) {
      push({ t: 'text', v: s[i + 1] })
      i += 2
      continue
    }
    if (s.startsWith('**', i)) {
      const end = s.indexOf('**', i + 2)
      if (end > i + 2) {
        push(styled('b', s.slice(i + 2, end)))
        i = end + 2
        continue
      }
    } else if (c === '`') {
      const end = s.indexOf('`', i + 1)
      if (end > i + 1) {
        push({ t: 'code', v: s.slice(i + 1, end) })
        i = end + 1
        continue
      }
    } else if (c === '[' || (c === '!' && s[i + 1] === '[')) {
      const l = link(s, i)
      if (l) {
        push({ t: l.img ? 'img' : 'a', v: l.v, href: l.href })
        i = l.end
        continue
      }
    } else if ((c === '_' || c === '*') && !WORD.test(s[i - 1] ?? ' ') && s[i + 1] && !/\s/.test(s[i + 1]) && s[i + 1] !== c) {
      let j = i
      let found = -1
      while ((j = s.indexOf(c, j + 1)) > -1) {
        if (!/\s/.test(s[j - 1]) && !WORD.test(s[j + 1] ?? ' ') && s[j + 1] !== c) {
          found = j
          break
        }
      }
      if (found > -1) {
        push(styled('i', s.slice(i + 1, found)))
        i = found + 1
        continue
      }
    }
    if (c === 'h' || c === 'H') {
      const url = bareUrl(s, i)
      if (url) {
        push({ t: 'a', v: url, href: url })
        i += url.length
        continue
      }
    }
    push({ t: 'text', v: c })
    i++
  }
  return out
}

function cells(line: string): Inline[][] {
  const t = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return t.split('|').map((c) => parseInline(c.trim()))
}

export function parseMd(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i++
      continue
    }
    if (line.trim().startsWith('```')) {
      const body: string[] = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) body.push(lines[i++])
      i++
      blocks.push({ t: 'pre', v: body.join('\n') })
      continue
    }
    if (line.includes('|') && i + 1 < lines.length && SEPARATOR.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const head = cells(line)
      const rows: Inline[][][] = []
      i += 2
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(cells(lines[i++]))
      blocks.push({ t: 'table', head, rows })
      continue
    }
    const list = BULLET.test(line) ? BULLET : NUMBERED.test(line) ? NUMBERED : null
    if (list) {
      const items: Inline[][] = []
      while (i < lines.length && list.test(lines[i])) items.push(parseInline(lines[i++].replace(list, '$1')))
      blocks.push({ t: 'list', ordered: list === NUMBERED, items })
      continue
    }
    if (/^\s*>/.test(line)) {
      const q: Inline[][] = []
      while (i < lines.length && /^\s*>/.test(lines[i])) q.push(parseInline(lines[i++].replace(/^\s*>\s?/, '')))
      blocks.push({ t: 'quote', lines: q })
      continue
    }
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line)
    if (heading) {
      blocks.push({ t: 'p', lines: [[{ t: 'b', v: heading[1] }]] })
      i++
      continue
    }
    const p: Inline[][] = []
    p.push(parseInline(lines[i++]))
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) p.push(parseInline(lines[i++]))
    blocks.push({ t: 'p', lines: p })
  }
  return blocks
}

function startsBlock(lines: string[], i: number): boolean {
  const l = lines[i]
  return (
    l.trim().startsWith('```') ||
    BULLET.test(l) ||
    NUMBERED.test(l) ||
    /^\s*>/.test(l) ||
    /^\s*#{1,6}\s/.test(l) ||
    (l.includes('|') && i + 1 < lines.length && SEPARATOR.test(lines[i + 1]))
  )
}
