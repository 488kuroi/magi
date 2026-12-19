import pg from 'pg'

/** Opens a pool and checks that Postgres answers; a refused connection becomes one readable line. */
export async function connect(url: string, opts: { timeoutMs?: number } = {}): Promise<pg.Pool> {
  const timeoutMs = opts.timeoutMs ?? 5000
  // A Postgres that accepts the connection but never answers (container paused or stuck) would hang startup for ever.
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: timeoutMs })
  // An idle client loses its connection when Postgres restarts: log it; the pool reconnects on the next query.
  pool.on('error', (err) => void process.stderr.write(`[db] ${err.message}\n`))
  try {
    await pool.query('select 1')
  } catch (err) {
    await pool.end().catch(() => {})
    const code = (err as { code?: string }).code
    const u = new URL(url)
    const where = `${u.hostname}:${u.port || 5432}`
    if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT') throw new Error(`Postgres not reachable at ${where}: start magi-pg`)
    if (/timeout/i.test((err as Error).message ?? '')) throw new Error(`Postgres not answering at ${where}: check magi-pg (no answer in ${timeoutMs / 1000} s)`)
    throw err
  }
  return pool
}
