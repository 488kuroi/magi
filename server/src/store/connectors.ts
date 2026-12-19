import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { MagusId } from '../agents/types.js'
import { IDS } from '../runtime/roles.js'
import { open, seal } from '../secrets.js'
import { USER } from './conversations.js'

export type Kind = 'linear' | 'jira' | 'notion'
export const KINDS: Kind[] = ['linear', 'jira', 'notion']
export type Level = 'read' | 'write'
export type Grant = Level | 'off'
export type Grants = Record<MagusId, Grant>

export interface ConnectorView {
  kind: Kind
  account: Record<string, unknown>
  grants: Grants
  /** False when the stored secret cannot be opened with this master key: the user must reconnect. */
  usable: boolean
}

export interface CallRow {
  /** Who made the call: the user from the Tickets page, or a Magus. */
  actor: 'user' | MagusId
  conversationId?: string
  magus?: MagusId
  tool: string
  input: unknown
  ok: boolean
  error?: string
}

const allOff = (): Grants => Object.fromEntries(IDS.map((id) => [id, 'off'])) as Grants

/**
 * Connectors (one per service for the installation, ticket 13), their sealed secrets and each Magus's Grant.
 * A secret leaves this class only through secret(), and only as the decrypted object.
 */
export class ConnectorStore {
  constructor(
    private pool: Pool,
    private key: Buffer | null,
    private userId = USER,
  ) {}

  async save(kind: Kind, secret: object, account: object): Promise<void> {
    if (!this.key) throw new Error('no master key: MAGI cannot store secrets')
    await this.pool.query(
      `insert into connectors (id, user_id, kind, account, secret) values ($1, $2, $3, $4, $5)
       on conflict (user_id, kind) do update set account = excluded.account, secret = excluded.secret, updated_at = now()`,
      [randomUUID(), this.userId, kind, account, seal(this.key, JSON.stringify(secret))],
    )
  }

  async list(): Promise<ConnectorView[]> {
    const { rows } = await this.pool.query<{ id: string; kind: Kind; account: Record<string, unknown>; secret: Buffer }>(
      'select id, kind, account, secret from connectors where user_id = $1 order by kind',
      [this.userId],
    )
    const out: ConnectorView[] = []
    for (const r of rows) out.push({ kind: r.kind, account: r.account, grants: await this.grantsOf(r.id), usable: this.opens(r.secret) !== null })
    return out
  }

  async secret<T = Record<string, string>>(kind: Kind): Promise<T | null> {
    const row = await this.row(kind)
    if (!row) return null
    const plain = this.opens(row.secret)
    return plain === null ? null : (JSON.parse(plain) as T)
  }

  async setAccount(kind: Kind, account: object): Promise<void> {
    await this.pool.query('update connectors set account = $3, updated_at = now() where user_id = $1 and kind = $2', [this.userId, kind, account])
  }

  async grants(kind: Kind): Promise<Grants> {
    const row = await this.row(kind)
    return row ? this.grantsOf(row.id) : allOff()
  }

  async setGrants(kind: Kind, g: Grants): Promise<void> {
    const row = await this.row(kind)
    if (!row) throw new Error(`${kind} is not connected`)
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      await client.query('delete from grants where connector_id = $1', [row.id])
      for (const id of IDS) {
        if (g[id] !== 'off') await client.query('insert into grants (connector_id, magus, level) values ($1, $2, $3)', [row.id, id, g[id]])
      }
      await client.query('commit')
    } catch (err) {
      await client.query('rollback')
      throw err
    } finally {
      client.release()
    }
  }

  async remove(kind: Kind): Promise<void> {
    await this.pool.query('delete from connectors where user_id = $1 and kind = $2', [this.userId, kind])
  }

  async logCall(r: CallRow): Promise<void> {
    await this.pool.query('insert into connector_calls (actor, conversation_id, magus, tool, input, ok, error) values ($1, $2, $3, $4, $5, $6, $7)', [
      r.actor,
      r.conversationId ?? null,
      r.magus ?? null,
      r.tool,
      JSON.stringify(r.input ?? {}),
      r.ok,
      r.error ?? null,
    ])
  }

  private async row(kind: Kind) {
    const { rows } = await this.pool.query<{ id: string; secret: Buffer }>('select id, secret from connectors where user_id = $1 and kind = $2', [this.userId, kind])
    return rows[0] ?? null
  }

  private async grantsOf(connectorId: string): Promise<Grants> {
    const g = allOff()
    const { rows } = await this.pool.query<{ magus: MagusId; level: Level }>('select magus, level from grants where connector_id = $1', [connectorId])
    for (const r of rows) if (IDS.includes(r.magus)) g[r.magus] = r.level
    return g
  }

  private opens(sealed: Buffer): string | null {
    if (!this.key) return null
    try {
      return open(this.key, sealed)
    } catch {
      return null
    }
  }
}
