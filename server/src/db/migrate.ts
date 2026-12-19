import { readdirSync, readFileSync } from 'node:fs'
import type { Pool } from 'pg'

const DIR = new URL('../../migrations/', import.meta.url)

/** Applies, in name order, each migration file not applied yet; one transaction per file. */
export async function migrate(pool: Pool): Promise<string[]> {
  await pool.query('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())')
  const done = new Set((await pool.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name))
  const applied: string[] = []
  for (const name of readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(name)) continue
    const client = await pool.connect()
    try {
      await client.query('begin')
      await client.query(readFileSync(new URL(name, DIR), 'utf8'))
      await client.query('insert into schema_migrations (name) values ($1)', [name])
      await client.query('commit')
      applied.push(name)
    } catch (err) {
      await client.query('rollback')
      throw err
    } finally {
      client.release()
    }
  }
  return applied
}
