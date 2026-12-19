#!/usr/bin/env node
/**
 * A scripted ACP agent for server/test/acp-driver.test.ts. Test code, not evidence (spec goal 6: the evidence is the probes).
 *
 * env FAKE_ACP_SCRIPT: JSON `{ stderr?: string, steps: Step[] }`. Steps run in order; each waits for one message from the client:
 *   - `expect`: a method name (a request or a notification from the client), or "response" for the client's reply to `id`.
 *   - `send`: messages written first (notifications, or requests to the client such as session/request_permission).
 *   - `reply`: the result for the expected request (or for the last request of method `replyTo`).
 *   - `error`: a JSON-RPC error instead of `reply`.
 *   - `exit`: exit with this code after the step.
 * A message that does not match the current step is ignored. With no steps left, the agent just waits (no answer at all).
 * env FAKE_ACP_LOG: a file where the agent appends its argv and env (first line), then every message it receives.
 */
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const script = JSON.parse(process.env.FAKE_ACP_SCRIPT ?? '{"steps":[]}')
const logPath = process.env.FAKE_ACP_LOG
const log = (o) => {
  if (logPath) appendFileSync(logPath, JSON.stringify(o) + '\n')
}
log({ argv: process.argv, env: process.env })
if (script.stderr) process.stderr.write(script.stderr)

const steps = script.steps ?? []
let i = 0
/** The last request id the client sent, per method. */
const ids = {}
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n')

createInterface({ input: process.stdin }).on('line', (line) => {
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  log({ in: msg })
  if (typeof msg.method === 'string' && msg.id !== undefined) ids[msg.method] = msg.id
  const step = steps[i]
  if (!step) return
  const match = step.expect === 'response' ? msg.method === undefined && msg.id === step.id : msg.method === step.expect
  if (!match) return
  i++
  for (const m of step.send ?? []) send(m)
  const id = step.replyTo ? ids[step.replyTo] : msg.id
  if ('reply' in step) send({ id, result: step.reply })
  if ('error' in step) send({ id, error: step.error })
  if (step.exit !== undefined) process.exit(step.exit)
}).on('close', () => process.exit(0))
