// The Tickets page against the MAGI server (/api/tickets). Tracker errors come back as their own text.
import { t } from '../i18n/index.ts'
import { apiFetch } from '../shell/authApi'
import type { FilterOptions, Person, Source, TicketFilter } from './filter'

export interface TicketRow {
  source: Source
  key: string
  title: string
  status: string
  assignee: string | null
  updatedAt: string
  url: string
}
export interface TFile {
  id: string
  name: string
  size: number | null
  author: string | null
  createdAt: string
  url: string
}
export interface TComment {
  id: string
  author: Person | null
  mine: boolean
  createdAt: string
  edited: boolean
  md: string
  lossy: string[]
}
export interface TicketFull extends TicketRow {
  project: { key: string; name: string }
  type?: string
  md: string
  lossy: string[]
  files: TFile[]
  comments: TComment[]
  parent?: { key: string; title: string }
  statusChoices: string[]
  assigneeChoices: Person[]
}
export interface TicketPatch {
  title?: string
  md?: string
  status?: string
  assignee?: string | null
}
export interface CreateInput {
  source: Source
  project: string
  type?: string
  title: string
  md: string
  status?: string
  assignee?: string | null
  parent?: string
}
export interface FileIn {
  name: string
  type: string
  data: string
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await apiFetch(`/api/tickets${path}`, {
      method,
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    })
  } catch {
    throw new Error(t('tickets.unreachable'))
  }
  if (!res.ok) {
    const msg = ((await res.json().catch(() => null)) as { error?: string } | null)?.error
    throw new Error(msg ?? (res.status === 413 ? t('tickets.fileTooLarge') : `HTTP ${res.status}`))
  }
  return (res.status === 204 ? undefined : await res.json()) as T
}

const tp = (source: Source, key: string) => `/${source}/${encodeURIComponent(key)}`
const fq = (f: TicketFilter) => `filter=${encodeURIComponent(JSON.stringify(f))}`

export const getFilter = () => call<TicketFilter>('GET', '/filter')
export const saveFilter = (f: TicketFilter) => call<void>('PUT', '/filter', f)
export const options = (f: TicketFilter) => call<FilterOptions>('GET', `/options?${fq(f)}`)
export const list = (f: TicketFilter, cursor: string | null) =>
  call<{ rows: TicketRow[]; cursor: string | null; errors?: Array<{ source: Source; error: string }> }>('GET', `?${fq(f)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
export const resolveRef = (text: string) => call<{ source: Source; key: string }>('GET', `/ref?text=${encodeURIComponent(text)}`)
export const get = (source: Source, key: string) => call<TicketFull>('GET', tp(source, key))
/** A write answers `{ notice }` when some images could only be written as links (Jira), else nothing. */
export type Written = { notice?: string } | undefined
export const patch = (source: Source, key: string, p: TicketPatch) => call<Written>('PATCH', tp(source, key), p)
export const create = (i: CreateInput) => call<{ key: string }>('POST', '', i)
export const remove = (source: Source, key: string) => call<void>('DELETE', tp(source, key))
export const comment = (source: Source, key: string, md: string, files: FileIn[]) => call<Written>('POST', `${tp(source, key)}/comments`, { md, files })
export const editComment = (source: Source, key: string, id: string, md: string) => call<Written>('PATCH', `${tp(source, key)}/comments/${encodeURIComponent(id)}`, { md })
export const deleteComment = (source: Source, key: string, id: string) => call<void>('DELETE', `${tp(source, key)}/comments/${encodeURIComponent(id)}`)
export const attach = (source: Source, key: string, f: FileIn) => call<void>('POST', `${tp(source, key)}/files`, f)
/** Puts a file on the Ticket for use inside text; answers the Markdown to insert at the cursor. */
export const upload = (source: Source, key: string, f: FileIn) => call<{ md: string }>('POST', `${tp(source, key)}/uploads`, f)
export const removeFile = (source: Source, key: string, id: string) => call<void>('DELETE', `${tp(source, key)}/files/${encodeURIComponent(id)}`)

export const MAX_FILE = 25 * 1024 * 1024

/** A picked file as base64 for the server; refuses one above 25 MB before reading it. */
export async function fileIn(file: File): Promise<FileIn> {
  if (file.size > MAX_FILE) throw new Error(`${file.name}: ${t('tickets.fileTooLarge')}`)
  const bytes = new Uint8Array(await file.arrayBuffer())
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return { name: file.name, type: file.type || 'application/octet-stream', data: btoa(bin) }
}
