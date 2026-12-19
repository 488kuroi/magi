/**
 * Jira's Atlassian Document Format ⇄ Markdown, for the Tickets page (spec: "Rich text").
 * Paragraphs, headings, bold, italic, code, links, lists, tables, code blocks, quotes and rules survive a round trip.
 * Anything else is still shown as its text where it has one, and is named in `lossy`: saving the Markdown back would drop it.
 */

export interface AdfMark {
  type: string
  attrs?: Record<string, unknown>
}
export interface AdfNode {
  type: string
  text?: string
  attrs?: Record<string, unknown>
  marks?: AdfMark[]
  content?: AdfNode[]
}
export interface AdfDoc {
  type: 'doc'
  version: 1
  content: AdfNode[]
}

/** Human names for the parts MAGI cannot write back; any other type is listed by its raw name. */
const NAMES: Record<string, string> = {
  media: 'media',
  mediaSingle: 'media',
  mediaGroup: 'media',
  mediaInline: 'media',
  inlineCard: 'inline card',
  blockCard: 'card',
  embedCard: 'card',
  nestedExpand: 'expand',
  taskList: 'task list',
  taskItem: 'task list',
  decisionList: 'decision list',
  decisionItem: 'decision list',
  textColor: 'text color',
  backgroundColor: 'background color',
  strike: 'strikethrough',
  subsup: 'subscript or superscript',
}

const KNOWN_MARKS = new Set(['strong', 'em', 'code', 'link'])

type Raw = { type?: unknown; text?: unknown; attrs?: Record<string, unknown>; marks?: unknown; content?: unknown }
const kids = (n: Raw): Raw[] => (Array.isArray(n.content) ? (n.content as Raw[]).filter((c) => c && typeof c === 'object') : [])

const WORDCHAR = /[\p{L}\p{N}]/u
/**
 * Plain text as Markdown that reads back as the same text: backticks, brackets and any `*`/`_` that could open
 * or close a mark get a backslash, and so does a backslash that would escape the next character.
 * A `*` or `_` between two letters or digits stays bare, as the reader never takes it for a mark.
 */
function escapeText(t: string): string {
  let out = ''
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!
    if (c === '`' || c === '[' || c === ']') out += '\\' + c
    else if (c === '\\') out += i + 1 >= t.length || /[\\`*_[\]()|#>!.+-]/.test(t[i + 1]!) ? '\\\\' : c
    else if ((c === '*' || c === '_') && !(WORDCHAR.test(t[i - 1] ?? ' ') && WORDCHAR.test(t[i + 1] ?? ' '))) out += '\\' + c
    else out += c
  }
  return out
}

/** A line that would start a block (heading, list, quote, rule, table) gets a backslash before its marker. */
const escapeLineStart = (line: string): string =>
  line.replace(/^(\s*)(#{1,6}(?=\s|$)|>|[-+](?=\s|$)|\|)/, '$1\\$2').replace(/^(\s*\d+)([.)])(?=\s|$)/, '$1\\$2').replace(/^(\s*)(-{3,})/, '$1\\$2')

const placeholder = (n: Raw) => (typeof n.attrs?.alt === 'string' && n.attrs.alt ? `[attachment: ${n.attrs.alt}]` : '[attachment]')

export interface ReadOptions {
  /** The URL an image's media id stands for (Jira: the attachment's content URL), or null when unknown. */
  mediaHref?: (mediaId: string) => string | null
}

export interface WriteOptions {
  /** The reference an image URL stands for (Jira: the attachment id), or null when it is not one of the Ticket's files. */
  imageRef?: (href: string) => string | null
}

const escapeAlt = (alt: string) => alt.replace(/[\\[\]]/g, '\\$&')
const unescapeMd = (s: string) => s.replace(/\\([\\`*_[\]()|#>!.+-])/g, '$1')

class Reader {
  lossy: string[] = []

  constructor(private readonly opts: ReadOptions = {}) {}

  note(type: string): void {
    const name = NAMES[type] ?? type
    if (!this.lossy.includes(name)) this.lossy.push(name)
  }

  blocks(nodes: Raw[]): string[] {
    return nodes.map((n) => this.block(n)).filter((b) => b !== '')
  }

  // Images are written back only as top-level blocks, so only a top-level image may read as one.
  private top = false

  /** The document's own blocks: the only place where an image reads as `![alt](href)`. */
  topBlocks(nodes: Raw[]): string[] {
    return nodes
      .map((n) => {
        this.top = true
        return this.block(n)
      })
      .filter((b) => b !== '')
  }

  block(n: Raw): string {
    const type = String(n.type ?? '')
    const top = this.top
    this.top = false
    switch (type) {
      case 'paragraph':
        return this.lines(kids(n))
      case 'mediaSingle': {
        const media = kids(n).find((c) => c.type === 'media')
        const id = typeof media?.attrs?.id === 'string' ? media.attrs.id : ''
        const href = id && top ? (this.opts.mediaHref?.(id) ?? null) : null
        if (href) {
          const alt = typeof media!.attrs!.alt === 'string' && media!.attrs!.alt ? media!.attrs!.alt : 'image'
          return `![${escapeAlt(alt)}](${href})`
        }
        this.note(type)
        return this.blocks(kids(n)).join('\n\n')
      }
      case 'media':
        this.note(type)
        return placeholder(n)
      case 'heading': {
        const level = Math.min(6, Math.max(1, Number(n.attrs?.level ?? 1) || 1))
        return `${'#'.repeat(level)} ${this.inline(kids(n))}`
      }
      case 'bulletList':
      case 'orderedList':
        return this.list(n)
      case 'codeBlock': {
        const lang = typeof n.attrs?.language === 'string' ? n.attrs.language : ''
        return '```' + lang + '\n' + kids(n).map((c) => (typeof c.text === 'string' ? c.text : '')).join('') + '\n```'
      }
      case 'blockquote':
        return this.blocks(kids(n))
          .join('\n\n')
          .split('\n')
          .map((l) => (l ? `> ${l}` : '>'))
          .join('\n')
      case 'rule':
        return '---'
      case 'table':
        return this.table(n)
      default:
        this.note(type)
        if (kids(n).length) {
          // Inline content (e.g. an unknown node holding text) reads as one line; block content as blocks.
          return kids(n).every((c) => c.type === 'text') ? this.inline(kids(n)) : this.blocks(kids(n)).join('\n\n')
        }
        return typeof n.text === 'string' ? n.text : ''
    }
  }

  list(n: Raw): string {
    const ordered = n.type === 'orderedList'
    const start = ordered ? Number(n.attrs?.order ?? 1) || 1 : 1
    return kids(n)
      .map((item, i) => {
        const marker = ordered ? `${start + i}. ` : '- '
        const pad = ' '.repeat(marker.length)
        const body = kids(item)
          .map((c) => (c.type === 'paragraph' ? this.lines(kids(c)) : this.block(c)))
          .join('\n')
        return body
          .split('\n')
          .map((l, j) => (j === 0 ? marker + l : l ? pad + l : l))
          .join('\n')
      })
      .join('\n')
  }

  table(n: Raw): string {
    const rows = kids(n).map((r) =>
      kids(r).map((cell) =>
        this.blocks(kids(cell))
          .join(' ')
          .replace(/\n/g, ' ')
          .replace(/\|/g, '\\|'),
      ),
    )
    if (!rows.length) return ''
    const width = Math.max(...rows.map((r) => r.length))
    const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ')} |`
    return [line(rows[0]!), line(Array.from({ length: width }, () => '---')), ...rows.slice(1).map(line)].join('\n')
  }

  /** A paragraph's text, each line kept from starting a block. */
  lines(nodes: Raw[]): string {
    return this.inline(nodes).split('\n').map(escapeLineStart).join('\n')
  }

  inline(nodes: Raw[]): string {
    return nodes
      .map((n) => {
        const type = String(n.type ?? '')
        const a = n.attrs ?? {}
        switch (type) {
          case 'text':
            return this.text(
              typeof n.text === 'string' ? n.text : '',
              // A mark that is not an object with a type (null, a number) is skipped.
              Array.isArray(n.marks) ? (n.marks as unknown[]).filter((m): m is AdfMark => !!m && typeof m === 'object' && typeof (m as AdfMark).type === 'string') : [],
            )
          case 'hardBreak':
            return '\n'
          case 'mention':
            this.note(type)
            return String(a.text ?? `@${String(a.id ?? '')}`)
          case 'emoji':
            this.note(type)
            return String(a.text ?? a.shortName ?? '')
          case 'status':
            this.note(type)
            return String(a.text ?? '')
          case 'date': {
            this.note(type)
            const d = new Date(Number(a.timestamp))
            return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10)
          }
          case 'inlineCard':
            this.note(type)
            return String(a.url ?? '')
          case 'mediaInline':
            this.note(type)
            return placeholder(n)
          default:
            this.note(type)
            return kids(n).length ? this.inline(kids(n)) : typeof n.text === 'string' ? n.text : ''
        }
      })
      .join('')
  }

  text(text: string, marks: AdfMark[]): string {
    for (const m of marks) if (!KNOWN_MARKS.has(m.type)) this.note(m.type)
    const has = (t: string) => marks.find((m) => m.type === t)
    const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text)!
    if (!core) return text
    let s = has('code') ? core! : escapeText(core!)
    if (has('code')) s = '`' + s + '`'
    if (has('em')) s = `_${s}_`
    if (has('strong')) s = `**${s}**`
    const href = has('link')?.attrs?.href
    if (typeof href === 'string') s = `[${s}](${href})`
    return lead + s + trail
  }
}

export function adfToMarkdown(doc: unknown, opts: ReadOptions = {}): { md: string; lossy: string[] } {
  if (typeof doc === 'string') return { md: doc, lossy: [] }
  if (!doc || typeof doc !== 'object') return { md: '', lossy: [] }
  const r = new Reader(opts)
  return { md: r.topBlocks(kids(doc as Raw)).join('\n\n'), lossy: r.lossy }
}

// ---------- Markdown → ADF ----------

const FENCE = /^```\s*([\w+#.-]*)\s*$/
const HEADING = /^(#{1,6})\s+(.*)$/
const RULE = /^\s{0,3}(-{3,}|\*{3,}|_{3,})\s*$/
const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/
const SEP = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/
const isTableStart = (lines: string[], i: number) => /^\s*\|/.test(lines[i]!) && i + 1 < lines.length && SEP.test(lines[i + 1]!.trim())
const startsBlock = (lines: string[], i: number) => {
  const l = lines[i]!
  return FENCE.test(l) || HEADING.test(l) || RULE.test(l) || LIST.test(l) || /^>/.test(l) || isTableStart(lines, i)
}

export function markdownToAdf(md: string, opts: WriteOptions = {}): AdfDoc {
  return { type: 'doc', version: 1, content: parseBlocks(md.replace(/\r\n?/g, '\n').split('\n'), opts.imageRef) }
}

/**
 * A paragraph that is exactly one `![alt](href)` whose href is a known file becomes a mediaSingle. The media id is
 * left empty and `__ref` carries the reference; the caller fills the id and strips `__ref` before sending.
 */
function image(line: string, imageRef?: WriteOptions['imageRef']): AdfNode | null {
  if (!imageRef || !line.startsWith('![')) return null
  const l = parseLink(line, 1)
  if (!l || l.end !== line.length) return null
  const ref = imageRef(l.href)
  if (!ref) return null
  return { type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { type: 'file', id: '', collection: '', alt: unescapeMd(l.label), __ref: ref } }] }
}

function paragraph(lines: string[]): AdfNode {
  const content: AdfNode[] = []
  lines.forEach((l, i) => {
    if (i > 0) content.push({ type: 'hardBreak' })
    content.push(...parseInline(l))
  })
  return content.length ? { type: 'paragraph', content } : { type: 'paragraph' }
}

function parseBlocks(lines: string[], imageRef?: WriteOptions['imageRef']): AdfNode[] {
  const out: AdfNode[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) {
      i++
      continue
    }
    let m: RegExpExecArray | null
    if ((m = FENCE.exec(line))) {
      const body: string[] = []
      i++
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) body.push(lines[i++]!)
      i++
      const node: AdfNode = { type: 'codeBlock' }
      if (m[1]) node.attrs = { language: m[1] }
      if (body.length) node.content = [{ type: 'text', text: body.join('\n') }]
      out.push(node)
    } else if ((m = HEADING.exec(line))) {
      const content = parseInline(m[2]!.trim())
      out.push({ type: 'heading', attrs: { level: m[1]!.length }, ...(content.length ? { content } : {}) })
      i++
    } else if (RULE.test(line)) {
      out.push({ type: 'rule' })
      i++
    } else if (isTableStart(lines, i)) {
      const rows: string[] = []
      while (i < lines.length && /^\s*\|/.test(lines[i]!)) rows.push(lines[i++]!)
      out.push(table(rows))
    } else if (/^>/.test(line)) {
      const inner: string[] = []
      while (i < lines.length && /^>/.test(lines[i]!)) inner.push(lines[i++]!.replace(/^> ?/, ''))
      out.push({ type: 'blockquote', content: parseBlocks(inner) })
    } else if (LIST.test(line)) {
      i = list(lines, i, out)
    } else {
      const para: string[] = [line]
      i++
      while (i < lines.length && lines[i]!.trim() && !startsBlock(lines, i)) para.push(lines[i++]!)
      out.push((para.length === 1 && image(para[0]!.trim(), imageRef)) || paragraph(para.map((l) => l.trim())))
    }
  }
  return out
}

/** Parses one list starting at lines[i]; returns the index after it. */
function list(lines: string[], i: number, out: AdfNode[]): number {
  const first = LIST.exec(lines[i]!)!
  const base = first[1]!.length
  const ordered = /\d/.test(first[2]!)
  const items: string[][] = []
  let contentIndent = 0
  while (i < lines.length) {
    const line = lines[i]!
    const m = LIST.exec(line)
    if (m && m[1]!.length === base && /\d/.test(m[2]!) === ordered) {
      contentIndent = base + m[2]!.length + 1
      items.push([m[3]!])
      i++
      continue
    }
    const indent = /^\s*/.exec(line)![0].length
    if (line.trim() && indent > base) {
      items[items.length - 1]!.push(line.slice(Math.min(indent, contentIndent)))
      i++
      continue
    }
    // A blank line keeps the list going only when the list goes on right after it.
    if (!line.trim() && i + 1 < lines.length) {
      const next = lines[i + 1]!
      const nm = LIST.exec(next)
      const nIndent = /^\s*/.exec(next)![0].length
      if ((nm && nm[1]!.length === base && /\d/.test(nm[2]!) === ordered) || (next.trim() && nIndent > base)) {
        i++
        continue
      }
    }
    break
  }
  const node: AdfNode = {
    type: ordered ? 'orderedList' : 'bulletList',
    content: items.map((lines) => ({ type: 'listItem', content: parseBlocks(lines) })),
  }
  const start = ordered ? parseInt(first[2]!, 10) : 1
  if (ordered && start !== 1) node.attrs = { order: start }
  out.push(node)
  return i
}

function table(rows: string[]): AdfNode {
  const cells = (row: string) =>
    row
      .trim()
      .replace(/^\|/, '')
      .replace(/(?<!\\)\|$/, '')
      .split(/(?<!\\)\|/)
      .map((c) => c.trim().replace(/\\\|/g, '|'))
  const header = cells(rows[0]!)
  const body = rows.slice(2).map(cells)
  const cell = (type: string, text: string): AdfNode => ({ type, attrs: {}, content: [paragraph(text ? [text] : [])] })
  return {
    type: 'table',
    attrs: { isNumberColumnEnabled: false, layout: 'default' },
    content: [
      { type: 'tableRow', content: header.map((h) => cell('tableHeader', h)) },
      ...body.map((r) => ({ type: 'tableRow', content: header.map((_, j) => cell('tableCell', r[j] ?? '')) })),
    ],
  }
}

const WORD = /[\p{L}\p{N}]/u
const ESCAPABLE = /[\\`*_[\]()|#>!.+-]/

function parseInline(s: string, marks: AdfMark[] = []): AdfNode[] {
  const out: AdfNode[] = []
  let buf = ''
  const push = (text: string, m: AdfMark[]) => {
    if (!text) return
    const last = out[out.length - 1]
    if (last?.type === 'text' && JSON.stringify(last.marks ?? []) === JSON.stringify(m)) last.text += text
    else out.push(m.length ? { type: 'text', text, marks: m } : { type: 'text', text })
  }
  const flush = () => {
    push(buf, marks)
    buf = ''
  }
  const append = (nodes: AdfNode[]) => {
    for (const n of nodes) {
      if (n.type === 'text') push(n.text!, n.marks ?? [])
      else out.push(n)
    }
  }
  let i = 0
  while (i < s.length) {
    const c = s[i]!
    if (c === '\\' && i + 1 < s.length && ESCAPABLE.test(s[i + 1]!)) {
      buf += s[i + 1]
      i += 2
      continue
    }
    if (c === '`') {
      const j = s.indexOf('`', i + 1)
      if (j > i + 1) {
        flush()
        // ADF allows code only together with a link.
        push(s.slice(i + 1, j), [...marks.filter((m) => m.type === 'link'), { type: 'code' }])
        i = j + 1
        continue
      }
    }
    if (c === '[' || (c === '!' && s[i + 1] === '[')) {
      const link = parseLink(s, c === '!' ? i + 1 : i)
      if (link) {
        flush()
        append(parseInline(link.label, [...marks, { type: 'link', attrs: { href: link.href } }]))
        i = link.end
        continue
      }
    }
    if (s.startsWith('**', i) && i + 2 < s.length && !/\s/.test(s[i + 2]!)) {
      let j = s.indexOf('**', i + 2)
      while (j > -1 && /\s/.test(s[j - 1]!)) j = s.indexOf('**', j + 1)
      if (j > i + 2) {
        flush()
        append(parseInline(s.slice(i + 2, j), [...marks, { type: 'strong' }]))
        i = j + 2
        continue
      }
    }
    if ((c === '_' || c === '*') && !WORD.test(s[i - 1] ?? ' ') && s[i + 1] && !/\s/.test(s[i + 1]!) && s[i + 1] !== c) {
      let j = i + 1
      let found = -1
      while ((j = s.indexOf(c, j + 1)) > -1) {
        if (!/\s/.test(s[j - 1]!) && !WORD.test(s[j + 1] ?? ' ') && s[j + 1] !== c) {
          found = j
          break
        }
      }
      if (found > -1) {
        flush()
        append(parseInline(s.slice(i + 1, found), [...marks, { type: 'em' }]))
        i = found + 1
        continue
      }
    }
    buf += c
    i++
  }
  flush()
  return out
}

/** `[label](http…)` at s[i]; nested brackets and parentheses are balanced. Other schemes are not links. */
function parseLink(s: string, i: number): { label: string; href: string; end: number } | null {
  let depth = 0
  let close = -1
  for (let k = i; k < s.length; k++) {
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
      return /^https?:\/\//i.test(href) ? { label: s.slice(i + 1, close), href, end: k + 1 } : null
    }
  }
  return null
}
