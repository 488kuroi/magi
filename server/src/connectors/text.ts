/** Vendor rich text ⇄ plain text for the Magi (spec: plain text both ways in this slice). */

type Node = { type?: string; text?: string; attrs?: Record<string, unknown>; marks?: Array<{ type: string; attrs?: Record<string, unknown> }>; content?: Node[] }

const inline = (nodes: Node[] = []): string =>
  nodes
    .map((n) => {
      switch (n.type) {
        case 'text': {
          const link = n.marks?.find((m) => m.type === 'link')?.attrs?.href
          return link ? `${n.text} (${link})` : (n.text ?? '')
        }
        case 'hardBreak':
          return '\n'
        case 'mention':
        case 'emoji':
          return String(n.attrs?.text ?? n.attrs?.shortName ?? '')
        case 'inlineCard':
          return String(n.attrs?.url ?? '')
        default:
          return inline(n.content)
      }
    })
    .join('')

function blocks(nodes: Node[] = [], prefix = ''): string[] {
  const out: string[] = []
  for (const n of nodes) {
    switch (n.type) {
      case 'paragraph':
        out.push(prefix + inline(n.content))
        break
      case 'heading':
        out.push(`${'#'.repeat(Number(n.attrs?.level ?? 1))} ${inline(n.content)}`)
        break
      case 'bulletList':
      case 'orderedList':
        n.content?.forEach((item, i) => {
          const mark = n.type === 'bulletList' ? '- ' : `${i + 1}. `
          const lines = blocks(item.content)
          out.push(...lines.map((l, j) => (j === 0 ? prefix + mark + l : prefix + '  ' + l)))
        })
        break
      case 'taskList':
        n.content?.forEach((item) => out.push(`${prefix}[${item.attrs?.state === 'DONE' ? 'x' : ' '}] ${inline(item.content)}`))
        break
      case 'codeBlock':
        out.push('```', inline(n.content), '```')
        break
      case 'blockquote':
        out.push(...blocks(n.content, '> '))
        break
      case 'rule':
        out.push('---')
        break
      default:
        if (n.content) out.push(...blocks(n.content, prefix))
        else if (n.text) out.push(prefix + n.text)
    }
  }
  return out
}

export function adfToText(doc: unknown): string {
  if (!doc || typeof doc !== 'object') return typeof doc === 'string' ? doc : ''
  return blocks((doc as Node).content).join('\n')
}

export function textToAdf(text: string): object {
  const paras = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
  return {
    type: 'doc',
    version: 1,
    content: paras.map((p) => ({
      type: 'paragraph',
      content: p.split('\n').flatMap((line, i) => (i === 0 ? [{ type: 'text', text: line }] : [{ type: 'hardBreak' }, { type: 'text', text: line }])),
    })),
  }
}

type Rich = Array<{ plain_text?: string }>
export const richText = (r: Rich | undefined): string => (r ?? []).map((x) => x.plain_text ?? '').join('')

/** Notion blocks as lines, each carrying its block id so a Magus can name the block to edit. */
export function blocksToText(list: Array<Record<string, unknown> & { id: string; type: string }>): string {
  return list
    .map((b) => {
      const body = (b[b.type] ?? {}) as { rich_text?: Rich; checked?: boolean; title?: string }
      const txt = richText(body.rich_text)
      let line: string
      switch (b.type) {
        case 'heading_1':
          line = `# ${txt}`
          break
        case 'heading_2':
          line = `## ${txt}`
          break
        case 'heading_3':
          line = `### ${txt}`
          break
        case 'to_do':
          line = `[${body.checked ? 'x' : ' '}] ${txt}`
          break
        case 'bulleted_list_item':
          line = `- ${txt}`
          break
        case 'numbered_list_item':
          line = `1. ${txt}`
          break
        case 'code':
          line = '```' + txt + '```'
          break
        case 'quote':
          line = `> ${txt}`
          break
        case 'divider':
          line = '---'
          break
        case 'child_page':
          line = `page: ${body.title ?? ''}`
          break
        case 'child_database':
          line = `database: ${body.title ?? ''}`
          break
        default:
          line = txt || `(${b.type})`
      }
      return `${line} [block ${b.id}]`
    })
    .join('\n')
}

/** Plain text → Notion paragraph blocks (one per non-empty paragraph). */
export function textToBlocks(text: string): object[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => ({ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: p.slice(0, 2000) } }] } }))
}
