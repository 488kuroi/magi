import { request } from './http.js'
import { blocksToText, richText, textToBlocks } from './text.js'
import { type Client, limit, opt, str, unknownOp } from './types.js'

const rich = (s: string) => [{ type: 'text', text: { content: s.slice(0, 2000) } }]

/** A Notion property value as plain text. */
function propText(p: any): string {
  switch (p?.type) {
    case 'title':
    case 'rich_text':
      return richText(p[p.type])
    case 'number':
      return p.number === null ? '' : String(p.number)
    case 'select':
    case 'status':
      return p[p.type]?.name ?? ''
    case 'multi_select':
      return p.multi_select.map((x: { name: string }) => x.name).join(', ')
    case 'date':
      return p.date ? p.date.start + (p.date.end ? ` → ${p.date.end}` : '') : ''
    case 'checkbox':
      return p.checkbox ? 'yes' : 'no'
    case 'url':
    case 'email':
    case 'phone_number':
      return p[p.type] ?? ''
    case 'people':
      return p.people.map((x: { name?: string }) => x.name ?? '?').join(', ')
    case 'relation':
      return `${p.relation.length} linked`
    case 'formula':
      return String(p.formula[p.formula.type] ?? '')
    case 'created_time':
    case 'last_edited_time':
      return p[p.type]
    default:
      return ''
  }
}

/** Plain value → Notion property value, following the property's type. */
function propValue(type: string, v: unknown): unknown {
  const s = String(v ?? '')
  switch (type) {
    case 'title':
    case 'rich_text':
      return { [type]: rich(s) }
    case 'number':
      return { number: s === '' ? null : Number(s) }
    case 'select':
    case 'status':
      return { [type]: s ? { name: s } : null }
    case 'multi_select':
      return { multi_select: s.split(',').map((x) => x.trim()).filter(Boolean).map((name) => ({ name })) }
    case 'checkbox':
      return { checkbox: v === true || /^(true|yes|1|x)$/i.test(s) }
    case 'date':
      return { date: s ? { start: s } : null }
    case 'url':
    case 'email':
    case 'phone_number':
      return { [type]: s || null }
    default:
      throw new Error(`Notion: property type "${type}" cannot be set by MAGI`)
  }
}

const titleOf = (o: any): string => {
  if (o.object === 'database') return richText(o.title) || '(untitled database)'
  const t = Object.values(o.properties ?? {}).find((p: any) => p.type === 'title')
  return propText(t) || '(untitled page)'
}

/** Notion through its official REST API with an internal-integration token (ticket 05 addendum). */
export function notionClient(secret: { token: string }, opts: { timeoutMs?: number } = {}): Client {
  const api = (path: string, init: { method?: string; body?: unknown } = {}) =>
    request('Notion', `https://api.notion.com/v1${path}`, { ...init, headers: { authorization: `Bearer ${secret.token}`, 'notion-version': '2022-06-28' } }, opts) as Promise<any>

  async function children(id: string): Promise<any[]> {
    const out: any[] = []
    let cursor: string | undefined
    for (let page = 0; page < 5; page++) {
      const r = await api(`/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ''}`)
      out.push(...r.results)
      if (!r.has_more) break
      cursor = r.next_cursor
    }
    return out
  }

  const isDatabase = async (id: string): Promise<any | null> => {
    try {
      return await api(`/databases/${id}`)
    } catch (err) {
      if (/not found|400/.test((err as Error).message)) return null
      throw err
    }
  }

  const ops: Record<string, (a: Record<string, unknown>) => Promise<string>> = {
    async search(a) {
      const body: Record<string, unknown> = { page_size: limit(a) }
      if (opt(a, 'query')) body.query = str(a, 'query')
      if (opt(a, 'kind') === 'page' || opt(a, 'kind') === 'database') body.filter = { property: 'object', value: opt(a, 'kind') }
      const r = await api('/search', { method: 'POST', body })
      return r.results.map((o: any) => `${o.object} ${o.id} — ${titleOf(o)}`).join('\n') || 'nothing found (only pages shared with the integration are visible)'
    },
    async get_page(a) {
      const id = str(a, 'id')
      const p = await api(`/pages/${id}`)
      const props = Object.entries(p.properties ?? {})
        .filter(([, v]: [string, any]) => v.type !== 'title')
        .map(([k, v]) => `${k}: ${propText(v)}`)
      return [`${titleOf(p)} (page ${p.id})`, `URL: ${p.url}`, ...props, '', 'Content:', blocksToText(await children(id)) || '(empty)'].join('\n')
    },
    async query_database(a) {
      const id = str(a, 'id')
      const db = await api(`/databases/${id}`)
      const titleProp = Object.entries(db.properties).find(([, v]: [string, any]) => v.type === 'title')?.[0]
      const body: Record<string, unknown> = { page_size: limit(a) }
      if (opt(a, 'text') && titleProp) body.filter = { property: titleProp, title: { contains: str(a, 'text') } }
      const r = await api(`/databases/${id}/query`, { method: 'POST', body })
      const rows = r.results.map((row: any) => {
        const fields = Object.entries(row.properties).map(([k, v]) => `${k}: ${propText(v)}`)
        return `- ${row.id} · ${fields.join(' · ')}`
      })
      return [`${richText(db.title)} (database ${db.id}), columns: ${Object.entries(db.properties).map(([k, v]: [string, any]) => `${k} (${v.type})`).join(', ')}`, ...rows].join('\n')
    },
    async list_comments(a) {
      const r = await api(`/comments?block_id=${str(a, 'id')}&page_size=100`)
      return r.results.map((c: any) => `- [${c.id}] ${c.created_time}: ${richText(c.rich_text)}`).join('\n') || 'no comments'
    },
    async create_page(a) {
      const parent = str(a, 'parent')
      const title = str(a, 'title')
      const db = await isDatabase(parent)
      const body: Record<string, unknown> = {}
      if (db) {
        const props: Record<string, unknown> = {}
        const titleProp = Object.entries(db.properties).find(([, v]: [string, any]) => v.type === 'title')![0]
        props[titleProp] = { title: rich(title) }
        for (const [k, v] of Object.entries((a.properties as Record<string, unknown>) ?? {})) {
          const def = db.properties[k]
          if (!def) throw new Error(`Notion: the database has no column "${k}"`)
          props[k] = propValue(def.type, v)
        }
        body.parent = { database_id: parent }
        body.properties = props
      } else {
        body.parent = { page_id: parent }
        body.properties = { title: { title: rich(title) } }
      }
      if (typeof a.content === 'string' && a.content.trim()) body.children = textToBlocks(a.content)
      const r = await api('/pages', { method: 'POST', body })
      return `created page ${r.id}${db ? ' (database row)' : ''} — ${r.url}`
    },
    async update_page(a) {
      const id = str(a, 'id')
      const p = await api(`/pages/${id}`)
      const props: Record<string, unknown> = {}
      for (const [k, v] of Object.entries((a.properties as Record<string, unknown>) ?? {})) {
        const def = p.properties[k]
        if (!def) throw new Error(`Notion: the page has no property "${k}" (have: ${Object.keys(p.properties).join(', ')})`)
        props[k] = propValue(def.type, v)
      }
      if (!Object.keys(props).length) throw new Error('nothing to change: give properties')
      await api(`/pages/${id}`, { method: 'PATCH', body: { properties: props } })
      return `page ${id} updated (${Object.keys(props).join(', ')})`
    },
    async append_blocks(a) {
      const blocks = textToBlocks(str(a, 'text'))
      await api(`/blocks/${str(a, 'id')}/children`, { method: 'PATCH', body: { children: blocks } })
      return `${blocks.length} paragraph(s) added to ${str(a, 'id')}`
    },
    async update_block(a) {
      const id = str(a, 'id')
      const b = await api(`/blocks/${id}`)
      if (!b[b.type] || !('rich_text' in b[b.type])) throw new Error(`Notion: a ${b.type} block has no text to replace`)
      await api(`/blocks/${id}`, { method: 'PATCH', body: { [b.type]: { rich_text: rich(str(a, 'text')) } } })
      return `block ${id} updated`
    },
    async comment(a) {
      const r = await api('/comments', { method: 'POST', body: { parent: { page_id: str(a, 'id') }, rich_text: rich(str(a, 'text')) } })
      return `comment ${r.id} added to ${str(a, 'id')}`
    },
    async trash_page(a) {
      await api(`/pages/${str(a, 'id')}`, { method: 'PATCH', body: { archived: true } })
      return `page ${str(a, 'id')} moved to the trash`
    },
    async delete_block(a) {
      await api(`/blocks/${str(a, 'id')}`, { method: 'DELETE' })
      return `block ${str(a, 'id')} deleted`
    },
  }

  return {
    async verify() {
      const me = await api('/users/me')
      const r = await api('/search', { method: 'POST', body: { page_size: 100 } })
      const pages = r.results.filter((o: any) => o.object === 'page').length
      return { integration: me.name, workspace: me.bot?.workspace_name ?? '', pages, databases: r.results.length - pages }
    },
    run: (op, args) => (ops[op] ?? (() => unknownOp('Notion', op)))(args),
  }
}
