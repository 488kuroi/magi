import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { connect } from '../src/db/pool.js'
import { migrate } from '../src/db/migrate.js'
import { getTicketFilter, setTicketFilter } from '../src/store/ticketFilters.js'
import type { TicketFilter } from '../src/tickets/types.js'

const TEST_DB = process.env.MAGI_TEST_DATABASE_URL ?? 'postgres://magi:magi@127.0.0.1:5433/magi_test'
let pool: Pool

beforeAll(async () => {
  pool = await connect(TEST_DB)
  await migrate(pool)
})
afterAll(() => pool.end())
beforeEach(async () => {
  await pool.query('truncate ticket_filters')
})

const f1: TicketFilter = { mine: true, unassigned: false, trackers: ['linear'], projects: 'all', statuses: 'open', text: '' }
const f2: TicketFilter = { mine: false, unassigned: true, trackers: 'all', projects: ['jira:KAN'], statuses: ['To Do', 'Done'], text: 'login' }

describe('saved ticket filters', () => {
  test('nothing saved gives null', async () => {
    expect(await getTicketFilter(pool)).toBeNull()
  })

  test('a saved filter comes back the same, and saving again replaces it', async () => {
    await setTicketFilter(pool, f1)
    expect(await getTicketFilter(pool)).toEqual(f1)
    await setTicketFilter(pool, f2)
    expect(await getTicketFilter(pool)).toEqual(f2)
    expect((await pool.query('select * from ticket_filters')).rowCount).toBe(1)
  })
})
