import { describe, expect, test } from 'vitest'
import { vendorKeyCheck } from '../src/agents/keyCheck.js'

// Spec 2026-12-09-agent-keys-in-page, coordinator fix 1: "Key OK" means the vendor accepted the key, through its free model-list endpoint.
// fetch is stubbed at the boundary: no network, no paid call.
const KEY = 'sk-ant-api03-CHECKME-0123456789abcdef'
type Call = { url: string; init: RequestInit }
const stub = (status: number, calls: Call[] = []) =>
  (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return { ok: status >= 200 && status < 300, status, json: async () => ({}), text: async () => '' } as unknown as Response
  }) as unknown as typeof fetch
const headersOf = (c: Call) => Object.fromEntries(Object.entries((c.init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]))

describe('vendorKeyCheck', () => {
  test('Claude Code: GET api.anthropic.com/v1/models with x-api-key and anthropic-version; the key only in a header', async () => {
    const calls: Call[] = []
    expect(await vendorKeyCheck('claude', KEY, stub(200, calls))).toEqual({ status: 'ok' })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://api.anthropic.com/v1/models')
    expect(calls[0]!.init.method ?? 'GET').toBe('GET')
    expect(headersOf(calls[0]!)).toMatchObject({ 'x-api-key': KEY, 'anthropic-version': '2023-06-01' })
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal)
  })

  test('Gemini: GET generativelanguage v1beta/models with x-goog-api-key, never the key in the URL', async () => {
    const calls: Call[] = []
    expect(await vendorKeyCheck('gemini', KEY, stub(200, calls))).toEqual({ status: 'ok' })
    expect(calls[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models')
    expect(calls[0]!.url).not.toContain(KEY)
    expect(headersOf(calls[0]!)).toMatchObject({ 'x-goog-api-key': KEY })
  })

  test('Codex: GET api.openai.com/v1/models with a Bearer header (ACP authenticate does not reach the vendor)', async () => {
    const calls: Call[] = []
    expect(await vendorKeyCheck('codex', KEY, stub(200, calls))).toEqual({ status: 'ok' })
    expect(calls[0]!.url).toBe('https://api.openai.com/v1/models')
    expect(headersOf(calls[0]!)).toMatchObject({ authorization: `Bearer ${KEY}` })
  })

  test('401 and 403 are "key rejected"; any other answer is "could not check: HTTP <status>"', async () => {
    for (const s of [401, 403]) expect(await vendorKeyCheck('claude', KEY, stub(s))).toEqual({ status: 'failed', error: 'key rejected' })
    expect(await vendorKeyCheck('gemini', KEY, stub(500))).toEqual({ status: 'failed', error: 'could not check: HTTP 500' })
    expect(await vendorKeyCheck('gemini', KEY, stub(429))).toEqual({ status: 'failed', error: 'could not check: HTTP 429' })
  })

  test('a network error or a timeout is "could not check: <short msg>", with the key redacted', async () => {
    const boom = (async () => {
      throw new Error(`connect ECONNREFUSED while sending ${KEY}`)
    }) as unknown as typeof fetch
    const r = await vendorKeyCheck('claude', KEY, boom)
    expect(r).toMatchObject({ status: 'failed' })
    expect((r as { error: string }).error).toMatch(/^could not check: connect ECONNREFUSED/)
    expect(JSON.stringify(r)).not.toContain(KEY)
    const hang = ((_u: unknown, init?: RequestInit) =>
      new Promise((_res, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'TimeoutError'))))) as unknown as typeof fetch
    expect(await vendorKeyCheck('claude', KEY, hang, 50)).toEqual({ status: 'failed', error: 'could not check: timed out' })
  })

  test('an agent with no known check (custom, other registry agents): null, and no request', async () => {
    const calls: Call[] = []
    expect(await vendorKeyCheck('kimi-code', KEY, stub(200, calls))).toBeNull()
    expect(await vendorKeyCheck('mine', KEY, stub(200, calls))).toBeNull()
    expect(calls).toHaveLength(0)
  })
})
