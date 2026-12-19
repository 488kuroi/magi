import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, mkdirSync, openSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import type { Pool } from 'pg'
import type { MagusId } from '../agents/types.js'
import { noOwnership, type Ownership } from './owner.js'
import { IDS } from './roles.js'

/**
 * Uploaded files, saved once (spec 2026-12-02-docker-runtime §8, decision 10). A file lives at
 * `<dataDir>/uploads/<conv>/<scope>/<id>-<safeName>` and reaches a Magus only as a line with its path (fileLine): the agent reads
 * it with its own tools, and its read error is its own output. Scopes:
 * - `shared`: group g-magi-all, folder 2750, files 640: every Magus reads it, none writes or adds.
 * - `<magus>`: group g-<magus>, folder 2750, files 640: only that Magus reads it.
 * The Conversation's folder is 711 (a Magus passes through, never lists it). Only MAGI writes there.
 */
export type Scope = 'shared' | MagusId
export const SCOPES: readonly Scope[] = ['shared', ...IDS]
/** The largest file MAGI takes (bytes): 20 MB, what fit in the say body before (30 MB of base64). */
export const MAX_UPLOAD = 20 * 1024 * 1024

export interface Upload { id: string; conversationId: string; scope: Scope; name: string; stored: string; size: number; createdAt: string }
/** What a turn tells a Magus about one file. */
export interface FileRef { name: string; size: number; path: string }

/** A Conversation id as MAGI makes them (a UUID); anything else never becomes a path. */
const CONV_ID = /^[A-Za-z0-9_-]+$/
const checkConv = (convId: string) => {
  if (!CONV_ID.test(convId)) throw new Error(`uploads: not a Conversation id: ${JSON.stringify(convId)}`)
}

/** The Conversation's uploads folder (an id that is not one throws: it never becomes a path). */
export const uploadsOf = (dataDir: string, convId: string) => {
  checkConv(convId)
  return join(dataDir, 'uploads', convId)
}

/** Same figures as the web composer's attachments (web/src/magi/attachments.ts fmtSize). */
export const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`)

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g
/**
 * The message line for one file: `File "<original name>" (<size>): <in-container path>`. A line break in a name is a space; the name is
 * JSON-quoted (S-61: a `"` cannot end it early) and bidi or zero-width characters are dropped (they could disguise it).
 */
export const fileLine = (f: FileRef) => `File ${JSON.stringify(f.name.replace(CONTROL, ' ').replace(/\p{Cf}/gu, ''))} (${fmtSize(f.size)}): ${f.path}`

/**
 * Device names Windows reserves, with or without an extension (CON, CON.txt), in any case (S-62: also CONIN$, CONOUT$, COM0/LPT0,
 * COM¹²³/LPT¹²³, and spaces before the extension, as in `CON .txt`, which Windows trims).
 */
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]) *(\.|$)/i
const MAX_CHARS = 120
/** With the 37-character id in front, a name stays under Linux's 255 bytes whatever its script (CJK is 3 bytes a character). */
const MAX_BYTES = 200
const trimEnd = (s: string) => s.replace(/[. ]+$/, '')
const fits = (s: string) => s.length <= MAX_CHARS && Buffer.byteLength(s) <= MAX_BYTES

/**
 * A file name safe to store (Review Focus 4): the last path segment only (`/` and `\` both split), no control characters, no
 * trailing dots or spaces (Windows drops them), never empty or dots only, a reserved Windows name prefixed with `_`, at most 120
 * characters and 200 bytes, cut by whole characters (never half a surrogate pair), keeping a short extension.
 * Collisions are impossible anyway: the stored name is `<random id>-<safeName>`.
 */
export function safeName(name: string): string {
  let n = String(name).replace(CONTROL, '')
  n = trimEnd(n.split(/[\\/]/).filter((s) => s !== '').pop() ?? '')
  if (!n) n = 'file'
  if (RESERVED.test(n)) n = `_${n}`
  if (fits(n)) return n
  const m = /\.[^.]{1,16}$/.exec(n)
  const ext = m && m.index > 0 ? m[0] : ''
  let stem = ''
  // for…of walks whole code points: a surrogate pair is kept or dropped together.
  for (const ch of n.slice(0, n.length - ext.length)) {
    if (!fits(stem + ch + ext)) break
    stem += ch
  }
  return (trimEnd(stem) || 'file') + ext
}


type Row = { id: string; conversation_id: string; scope: Scope; name: string; stored: string; size: string | number; created_at: Date | string }
const fromRow = (r: Row): Upload => ({
  id: r.id,
  conversationId: r.conversation_id,
  scope: r.scope,
  name: r.name,
  stored: r.stored,
  size: Number(r.size),
  createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
})
const COLS = 'id, conversation_id, scope, name, stored, size, created_at'

export class Uploads {
  constructor(
    private db: Pick<Pool, 'query'>,
    private dataDir: string,
    private own: Ownership = noOwnership,
  ) {}

  dirOf(convId: string, scope: Scope): string {
    checkConv(convId)
    return join(uploadsOf(this.dataDir, convId), scope)
  }

  pathFor(u: Upload): string {
    return join(this.dirOf(u.conversationId, u.scope), u.stored)
  }

  /** The folders a Magus may read: the shared one, then its own (declared at its session start where the agent supports it). */
  readDirs(convId: string, magus: MagusId): string[] {
    return [this.dirOf(convId, 'shared'), this.dirOf(convId, magus)]
  }

  /** Makes the Conversation's folders with their groups and modes (idempotent). */
  async prepare(convId: string): Promise<void> {
    checkConv(convId)
    const base = uploadsOf(this.dataDir, convId)
    mkdirSync(base, { recursive: true })
    chmodSync(base, 0o711)
    const shared = this.dirOf(convId, 'shared')
    mkdirSync(shared, { recursive: true })
    this.own.sharedReadOnly(shared)
    for (const id of IDS) {
      const dir = this.dirOf(convId, id)
      mkdirSync(dir, { recursive: true })
      this.own.readOnlyDir(id, dir)
    }
  }

  /** Saves the bytes once under a generated name (never over another file), then its row. */
  async save(convId: string, scope: Scope, name: string, data: Buffer): Promise<Upload> {
    if (!SCOPES.includes(scope)) throw new Error(`uploads: unknown scope ${JSON.stringify(scope)}`)
    await this.prepare(convId)
    const id = randomUUID()
    const u: Upload = { id, conversationId: convId, scope, name, stored: `${id}-${safeName(name)}`, size: data.length, createdAt: new Date().toISOString() }
    const path = this.pathFor(u)
    // O_EXCL + O_NOFOLLOW: a new file or nothing (a link or an existing name fails the open).
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      for (let off = 0; off < data.length; ) off += writeSync(fd, data, off, data.length - off)
    } finally {
      closeSync(fd)
    }
    if (scope === 'shared') this.own.sharedReadOnly(path)
    else this.own.readOnlyDir(scope, path)
    try {
      await this.db.query(`insert into uploads (id, conversation_id, scope, name, stored, size, created_at) values ($1, $2, $3, $4, $5, $6, $7)`, [
        u.id, convId, scope, name, u.stored, u.size, u.createdAt,
      ])
    } catch (err) {
      rmSync(path, { force: true })
      throw err
    }
    return u
  }

  async list(convId: string): Promise<Upload[]> {
    const { rows } = await this.db.query(`select ${COLS} from uploads where conversation_id = $1 order by created_at, id`, [convId])
    return (rows as Row[]).map(fromRow)
  }

  /** The Conversation's uploads with these ids, in the order asked; an id that is not this Conversation's is missing. */
  async get(convId: string, ids: string[]): Promise<Upload[]> {
    if (!ids.length) return []
    const { rows } = await this.db.query(`select ${COLS} from uploads where conversation_id = $1 and id = any($2::text[])`, [convId, ids])
    const by = new Map((rows as Row[]).map((r) => [r.id, fromRow(r)]))
    return ids.flatMap((id) => (by.has(id) ? [by.get(id)!] : []))
  }

  /** Deletes one file and its row; false when the Conversation has no such file. */
  async remove(convId: string, id: string): Promise<boolean> {
    const { rows } = await this.db.query(`delete from uploads where conversation_id = $1 and id = $2 returning ${COLS}`, [convId, id])
    for (const r of rows as Row[]) rmSync(this.pathFor(fromRow(r)), { force: true })
    return rows.length > 0
  }

  /** Deletes every file of one scope (a Magus's private exchange, spec decision 12). */
  async removeScope(convId: string, scope: Scope): Promise<void> {
    const { rows } = await this.db.query(`delete from uploads where conversation_id = $1 and scope = $2 returning ${COLS}`, [convId, scope])
    for (const r of rows as Row[]) rmSync(this.pathFor(fromRow(r)), { force: true })
  }

  /** Deletes the Conversation's whole uploads folder and its rows. */
  async removeConversation(convId: string): Promise<void> {
    checkConv(convId)
    rmSync(uploadsOf(this.dataDir, convId), { recursive: true, force: true })
    await this.db.query('delete from uploads where conversation_id = $1', [convId])
  }
}
