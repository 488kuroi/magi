// The Projects page's data, all from the MAGI server: GET /api/project (the Project MAGI runs on and the other known Projects, each
// with its folder and kind) and GET /api/conversations (the open Project's Conversations). The `.ts` extension lets node --test load
// this file without a bundler.
import { t, tn } from '../i18n/index.ts'
import { apiFetch } from '../shell/authApi.ts'
import { listConversations, type ConversationRow } from '../conversations/conversationsApi.ts'

export type ProjectKind = 'git' | 'folder' | null

/** One Project as GET /api/projects lists it (spec 2026-12-18-several-projects). */
export interface ProjectRow {
  id: string
  name: string
  folder: string
  kind: ProjectKind
  conversations: number
  inUse: boolean
}

const unreachable = () => t('conversations.unreachable')
const whyOf = async (res: Response) => ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? t('conversations.serverError', { status: res.status })

export async function loadProjects(): Promise<{ projects: ProjectRow[]; conversations: ConversationRow[] } | { error: string }> {
  try {
    const [p, c] = await Promise.all([apiFetch('/api/projects'), listConversations()])
    if (!p.ok) return { error: t('projects.readError', { why: await whyOf(p) }) }
    if ('error' in c) return { error: t('projects.readConversationsError', { error: c.error }) }
    return { projects: (await p.json()) as ProjectRow[], conversations: c.rows }
  } catch {
    return { error: t('projects.readError', { why: unreachable() }) }
  }
}

/** Every Project (GET /api/projects), or null when unreadable (the pickers then offer only the Project in use). */
export async function listProjects(): Promise<ProjectRow[] | null> {
  try {
    const res = await apiFetch('/api/projects')
    return res.ok ? ((await res.json()) as ProjectRow[]) : null
  } catch {
    return null
  }
}

async function send(url: string, method: string, body?: object): Promise<{ ok: true; json: unknown } | { error: string }> {
  try {
    const res = await apiFetch(url, body ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { method })
    if (!res.ok) return { error: await whyOf(res) }
    return { ok: true, json: res.status === 204 ? null : await res.json().catch(() => null) }
  } catch {
    return { error: unreachable() }
  }
}

/** "+ New Project": a folder inside the share (relative), and an optional name. */
export const addProject = (folder: string, name: string) => send('/api/projects', 'POST', name.trim() ? { folder, name } : { folder })
/** "Open": MAGI is on that Project now. */
export const openProject = (id: string) => send(`/api/projects/${encodeURIComponent(id)}/open`, 'POST')
/** "Remove": null when done, else why not (a Project with Conversations is not removed). */
export async function removeProject(id: string): Promise<string | null> {
  const r = await send(`/api/projects/${encodeURIComponent(id)}`, 'DELETE')
  return 'error' in r ? r.error : null
}

/** The share's folders one level down (GET /api/share/folders), for the "+ New Project" list. */
export async function shareFolders(path: string): Promise<{ path: string; folders: Array<{ name: string; path: string; kind: Exclude<ProjectKind, null> }> } | { error: string }> {
  const r = await send(`/api/share/folders?path=${encodeURIComponent(path)}`, 'GET')
  return 'error' in r ? r : (r.json as { path: string; folders: Array<{ name: string; path: string; kind: Exclude<ProjectKind, null> }> })
}

/** The kind badge (spec 2026-12-04-plain-folder-projects ruling 1: a `.git` at the folder's root, or none). */
export function kindLabel(kind: ProjectKind | undefined): string {
  return kind === 'git' ? t('projects.kind.git') : kind === 'folder' ? t('projects.kind.folder') : t('projects.kind.unknown')
}

export function kindHint(kind: ProjectKind | undefined): string {
  if (kind === 'git') return t('projects.hint.git')
  if (kind === 'folder') return t('projects.hint.folder')
  return t('projects.hint.unknown')
}

export const conversationsLabel = (n: number): string => (n === 0 ? t('projects.conversations.none') : tn('projects.conversations', n))
