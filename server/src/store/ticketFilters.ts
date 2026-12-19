import type { Pool } from 'pg'
import type { TicketFilter } from '../tickets/types.js'
import { USER } from './conversations.js'

/** The Tickets page's saved filter, the same on every device. */
export async function getTicketFilter(pool: Pool, userId = USER): Promise<TicketFilter | null> {
  const { rows } = await pool.query<{ filter: TicketFilter }>('select filter from ticket_filters where user_id = $1', [userId])
  return rows[0]?.filter ?? null
}

export async function setTicketFilter(pool: Pool, f: TicketFilter, userId = USER): Promise<void> {
  await pool.query(
    `insert into ticket_filters (user_id, filter) values ($1, $2)
     on conflict (user_id) do update set filter = excluded.filter, updated_at = now()`,
    [userId, JSON.stringify(f)],
  )
}
