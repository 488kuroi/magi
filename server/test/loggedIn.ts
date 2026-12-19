import { createHash } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { COOKIE, openSession, PAGE_HEADER } from '../src/auth.js'

/** A signed-in browser: the Cookie header and the page token (spec 2026-12-04 §6b). */
export interface TestSession {
  cookie: string
  pageToken: string
}

/** The stored keys of the sessions this helper opened in this test file (S-70). */
const opened: string[] = []

/** Deletes the sessions loggedIn opened (S-70: they piled up across runs); each test file calls it in afterAll, before pool.end(). */
export async function dropSessions(pool: Pool): Promise<void> {
  if (opened.length) await pool.query('delete from login_sessions where id = any($1)', [opened.splice(0)])
}

/**
 * Signs a test app in (the API login, auth.ts): opens a session and makes every app.inject carry its cookie and page token header.
 * Returns both, for requests sent with fetch to a listening app (the event stream takes the token as `?session=`).
 */
export async function loggedIn(app: FastifyInstance, pool: Pool): Promise<TestSession> {
  const s = await openSession(pool)
  opened.push(createHash('sha256').update(s.cookie).digest('hex'))
  const cookie = `${COOKIE}=${s.cookie}`
  const inject = app.inject.bind(app) as (o: object) => ReturnType<FastifyInstance['inject']>
  app.inject = ((o: { headers?: Record<string, string> }) => inject({ ...o, headers: { cookie, [PAGE_HEADER]: s.pageToken, ...o.headers } })) as never
  return { cookie, pageToken: s.pageToken }
}
