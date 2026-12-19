import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { basename } from 'node:path'
import type { Pool } from 'pg'
import { uploadsOf } from '../runtime/uploads.js'

/** V1 is single-user (Q-05); the column exists so isolation stays testable. */
export const USER = 'local'

export interface Project { id: string; userId: string; folder: string; name: string }
export interface Conversation { id: string; projectId: string; title: string; status: 'active' | 'archived' }
export interface ConversationRow {
  id: string
  title: string
  status: 'active' | 'archived'
  updatedAt: string
  lastLine: string
  /** The linked Ticket (spec 2026-12-08-ticket-to-conversation), or null. */
  ticket: { source: 'jira' | 'linear'; key: string; title: string; url: string } | null
  /** A changed Ticket waiting for the user (spec 2026-12-08-requirements-watcher), or null. */
  notice: 'pending' | 'review' | null
}

/** A Project's name: its folder's last part (S-06), so the list says which Project a Conversation belongs to. */
export const projectName = (folder: string): string => basename(folder.replace(/[/\\]+$/, '')) || folder

/** The Project row of a folder; an existing row takes the given name (rows made before S-06 were all "sample"). */
export async function ensureProject(pool: Pool, folder: string, name: string): Promise<Project> {
  const { rows } = await pool.query(
    `insert into projects (id, user_id, folder, name) values ($1, $2, $3, $4)
     on conflict (folder) do update set name = excluded.name
     returning id, user_id, folder, name`,
    [randomUUID(), USER, folder, name],
  )
  const r = rows[0]
  return { id: r.id, userId: r.user_id, folder: r.folder, name: r.name }
}

export async function createConversation(pool: Pool, projectId: string): Promise<Conversation> {
  const id = randomUUID()
  await pool.query('insert into conversations (id, user_id, project_id) values ($1, $2, $3)', [id, USER, projectId])
  return { id, projectId, title: '', status: 'active' }
}

export async function getConversation(pool: Pool, id: string): Promise<Conversation | null> {
  const { rows } = await pool.query('select id, project_id, title, status from conversations where id = $1 and user_id = $2', [id, USER])
  return rows[0] ? { id: rows[0].id, projectId: rows[0].project_id, title: rows[0].title, status: rows[0].status } : null
}

export async function getProject(pool: Pool, id: string): Promise<Project | null> {
  const { rows } = await pool.query('select id, user_id, folder, name from projects where id = $1 and user_id = $2', [id, USER])
  return rows[0] ? { id: rows[0].id, userId: rows[0].user_id, folder: rows[0].folder, name: rows[0].name } : null
}

/** Every Project with its Conversation count (spec 2026-12-18-several-projects: the Projects page), in the order they were added. */
export async function listProjects(pool: Pool): Promise<Array<Project & { conversations: number }>> {
  const { rows } = await pool.query(
    `select p.id, p.user_id, p.folder, p.name, count(c.id)::int as n
     from projects p left join conversations c on c.project_id = p.id
     where p.user_id = $1
     group by p.id, p.user_id, p.folder, p.name, p.created_at
     order by p.created_at, p.name`,
    [USER],
  )
  return rows.map((r) => ({ id: r.id, userId: r.user_id, folder: r.folder, name: r.name, conversations: r.n }))
}

/** The starting Project at MAGI's start: added when missing, an existing row keeps its name (the user may have changed it). */
export async function ensureStartProject(pool: Pool, folder: string, name: string): Promise<Project> {
  await pool.query('insert into projects (id, user_id, folder, name) values ($1, $2, $3, $4) on conflict (folder) do nothing', [randomUUID(), USER, folder, name])
  const { rows } = await pool.query('select id, user_id, folder, name from projects where folder = $1', [folder])
  const r = rows[0]
  return { id: r.id, userId: r.user_id, folder: r.folder, name: r.name }
}

/** "+ New Project": the Project row of a checked folder, or null when that folder is a Project already. */
export async function addProject(pool: Pool, folder: string, name: string): Promise<Project | null> {
  const { rows } = await pool.query(
    'insert into projects (id, user_id, folder, name) values ($1, $2, $3, $4) on conflict (folder) do nothing returning id, user_id, folder, name',
    [randomUUID(), USER, folder, name],
  )
  const r = rows[0]
  return r ? { id: r.id, userId: r.user_id, folder: r.folder, name: r.name } : null
}

/** "Remove": the row only (the folder is never touched). False when there is no such Project or it holds Conversations. */
export async function removeProject(pool: Pool, id: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    'delete from projects p where p.id = $1 and p.user_id = $2 and not exists (select 1 from conversations c where c.project_id = p.id)',
    [id, USER],
  )
  return (rowCount ?? 0) > 0
}

/** The other Projects that hold Conversations (S-06): their Conversations are not in this Project's list, so the page names them. */
export async function otherProjects(pool: Pool, projectId: string): Promise<Array<{ id: string; name: string; folder: string; conversations: number }>> {
  const { rows } = await pool.query(
    `select p.id, p.name, p.folder, count(c.id)::int as n
     from projects p join conversations c on c.project_id = p.id
     where p.id <> $1 and p.user_id = $2
     group by p.id, p.name, p.folder
     order by p.name`,
    [projectId, USER],
  )
  return rows.map((r) => ({ id: r.id, name: r.name, folder: r.folder, conversations: r.n }))
}

/** Newest activity first; lastLine is the text of the last MAGI reply, single-Magus reply or operator message. */
export async function listConversations(pool: Pool, projectId: string): Promise<ConversationRow[]> {
  const { rows } = await pool.query(
    `select c.id, c.title, c.status, c.updated_at,
       (select e.data->>'text' from events e
         where e.conversation_id = c.id and e.type in ('synth', 'reply', 'user')
         order by e.seq desc limit 1) as last_line,
       t.source as t_source, t.key as t_key, t.title as t_title, t.url as t_url, t.notice_state
     from conversations c left join conversation_tickets t on t.conversation_id = c.id
     where c.project_id = $1 and c.user_id = $2
     order by c.updated_at desc`,
    [projectId, USER],
  )
  return rows.map((r) => ({ id: r.id, title: r.title, status: r.status, updatedAt: r.updated_at.toISOString(), lastLine: r.last_line ?? '', ticket: r.t_key ? { source: r.t_source, key: r.t_key, title: r.t_title, url: r.t_url } : null, notice: r.notice_state ?? null }))
}

/** Archived Conversations leave the Active list (the Conversations page's Archived tab); unarchive brings them back. */
export async function setStatus(pool: Pool, id: string, status: Conversation['status']): Promise<void> {
  await pool.query('update conversations set status = $2 where id = $1 and user_id = $3', [id, status, USER])
}

export async function setTitle(pool: Pool, id: string, title: string): Promise<void> {
  await pool.query('update conversations set title = $2 where id = $1', [id, title])
}

/**
 * Deletes the Conversation's rows (events, sessions and uploads go with it) and, given MAGI's data folder, its uploads folder first:
 * a folder that cannot be removed fails the delete with the rows still there, so it can be tried again.
 */
export async function deleteConversation(pool: Pool, id: string, dataDir?: string): Promise<void> {
  if (dataDir) rmSync(uploadsOf(dataDir, id), { recursive: true, force: true })
  await pool.query('delete from conversations where id = $1 and user_id = $2', [id, USER])
}
