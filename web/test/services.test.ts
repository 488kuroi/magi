// Run with: node --test web/test/*.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyServiceEvent, createServicesSync, runningLabel, fetchStart, serviceAddress, serviceButtons, servicesEvent, servicesFetched, servicesInit, stateLabel, type Service } from '../src/magi/live/services.ts'

const svc = (over: Partial<Service> = {}): Service => ({ id: 's1', owner: 'merged', name: 'web', kind: 'http', path: '/', port: 5180, state: 'running', ...over })
const loc = { protocol: 'http:', hostname: 'localhost' }

test('an http service links to the page host on its own port, with its path', () => {
  assert.deepEqual(serviceAddress(loc, svc({ path: '/app?x=1' })), { href: 'http://localhost:5180/app?x=1', text: 'http://localhost:5180/app?x=1' })
  assert.deepEqual(serviceAddress({ protocol: 'https:', hostname: '192.168.1.4' }, svc({ port: 5183 })), { href: 'http://192.168.1.4:5183/', text: 'http://192.168.1.4:5183/' })
})

test('a tcp service has no link, only host:port', () => {
  assert.deepEqual(serviceAddress(loc, svc({ kind: 'tcp', port: 5185 })), { href: null, text: 'localhost:5185' })
})

test('an IPv6 hostname is wrapped in [] (once)', () => {
  assert.equal(serviceAddress({ protocol: 'http:', hostname: '::1' }, svc()).href, 'http://[::1]:5180/')
  assert.equal(serviceAddress({ protocol: 'http:', hostname: '[::1]' }, svc()).href, 'http://[::1]:5180/')
  assert.equal(serviceAddress({ protocol: 'http:', hostname: '::1' }, svc({ kind: 'tcp' })).text, '[::1]:5180')
})

test('a path that does not start with a single / is dropped: the link stays on the port root', () => {
  for (const path of ['javascript:x', '//evil', '//evil.example/x', 'evil', '', '/\\evil', '/a b'])
    assert.equal(serviceAddress(loc, svc({ path })).href, 'http://localhost:5180/', path)
})

test('a port that is not a valid number gives no link', () => {
  assert.equal(serviceAddress(loc, svc({ port: 0 })).href, null)
  assert.equal(serviceAddress(loc, svc({ port: 70000 })).href, null)
  assert.equal(serviceAddress(loc, svc({ port: 5180.5 })).href, null)
})

test('a service event changes only the state of that service', () => {
  const list = [svc(), svc({ id: 's2', owner: 'casper', name: 'api', state: 'starting' })]
  const next = applyServiceEvent(list, { id: 's2', state: 'running' })
  assert.deepEqual(next, [list[0], { ...list[1], state: 'running' }])
  assert.equal(next[0], list[0])
  assert.equal(list[1].state, 'starting', 'the old list is not changed')
})

test('an event for an unknown service leaves the list as it is', () => {
  const list = [svc()]
  assert.equal(applyServiceEvent(list, { id: 'nope', state: 'failed' }), list)
})

test('buttons per owner (spec §6): Stop, Start, Remove for merged; Release for a Magus service', () => {
  assert.deepEqual(serviceButtons(svc()), [
    { op: 'stop', label: 'Stop', disabled: false },
    { op: 'start', label: 'Start', disabled: true },
    { op: 'release', label: 'Remove', disabled: false },
  ])
  for (const owner of ['melchior', 'balthasar', 'casper'] as const) assert.deepEqual(serviceButtons(svc({ owner })), [{ op: 'release', label: 'Release', disabled: false }])
})

// W-12: Start on a running service and Stop on a stopped one do nothing: they are disabled by state.
test('Stop and Start are enabled only where they do something', () => {
  const enabled = (state: Service['state']) => serviceButtons(svc({ state })).filter((b) => !b.disabled).map((b) => b.op)
  assert.deepEqual(enabled('running'), ['stop', 'release'])
  assert.deepEqual(enabled('starting'), ['stop', 'release'])
  assert.deepEqual(enabled('not-listening'), ['stop', 'release'])
  assert.deepEqual(enabled('stopped'), ['start', 'release'])
  assert.deepEqual(enabled('failed'), ['start', 'release'])
})

// W-14: the useMagi wiring of the services card (createServicesSync), driven by a fake EventSource and a fake apiFetch.
test('services wiring: an unknown-id event lists again; a Conversation switch empties the list and drops the old answer', async () => {
  const calls: string[] = []
  const answers = new Map<string, () => Service[]>()
  const waiting: Array<() => void> = []
  let hold = false
  const apiFetch = async (path: string) => {
    calls.push(path)
    if (hold) await new Promise<void>((r) => waiting.push(r))
    const conv = path.split('/')[3]
    return new Response(JSON.stringify(answers.get(conv)?.() ?? []), { status: 200 })
  }
  const shown: Service[][] = []
  const sync = createServicesSync(apiFetch, (list) => shown.push(list))
  // A fake EventSource: its messages go through the same routing as useMagi's onmessage.
  const es = { onmessage: null as null | ((m: { data: string }) => void) }
  const open = (conv: string) => (es.onmessage = (m) => {
    const e = JSON.parse(m.data) as { type: string; id: string; state: Service['state'] }
    if (e.type === 'service') sync.event(conv, { id: String(e.id), state: e.state })
  })

  sync.setConv('A')
  open('A')
  answers.set('A', () => [svc({ id: 's1' })])
  await sync.refresh()
  assert.deepEqual(shown.at(-1)!.map((s) => s.id), ['s1'])
  assert.deepEqual(calls, ['/api/conversations/A/services'])

  // A known id: only its state changes, no new request.
  es.onmessage!({ data: JSON.stringify({ type: 'service', id: 's1', state: 'stopped' }) })
  assert.equal(shown.at(-1)![0].state, 'stopped')
  assert.equal(calls.length, 1)

  // An unknown id (just declared): the list is asked for again.
  answers.set('A', () => [svc({ id: 's1', state: 'stopped' }), svc({ id: 's2', state: 'starting' })])
  es.onmessage!({ data: JSON.stringify({ type: 'service', id: 's2', state: 'starting' }) })
  assert.equal(calls.length, 2)
  await new Promise((r) => setTimeout(r, 0))
  assert.deepEqual(shown.at(-1)!.map((s) => s.id), ['s1', 's2'])

  // A Conversation switch while A's list is in flight: the list empties at once, and A's late answer never shows on B.
  hold = true
  const late = sync.refresh()
  sync.setConv('B')
  open('B')
  assert.deepEqual(shown.at(-1), [])
  waiting.splice(0).forEach((r) => r())
  await late
  assert.deepEqual(shown.at(-1), [])
  hold = false
})

test('the state reads as the spec names it', () => {
  assert.deepEqual(['starting', 'running', 'not-listening', 'failed', 'stopped'].map((s) => stateLabel(s as Service['state'])), ['starting', 'running', 'not listening', 'failed', 'stopped'])
})

test('switching Conversation empties the list, and a response for the previous one is dropped (review I1)', () => {
  let st = servicesInit('A')
  const t = fetchStart(st)
  st = servicesInit('B')
  assert.deepEqual(st.list, [])
  assert.equal(servicesFetched(st, t, [svc()]), st)
  assert.equal(servicesEvent(st, 'A', { id: 's1', state: 'failed' }).store, st, "an event of A does not reach B's list")
  assert.deepEqual(servicesFetched(st, fetchStart(st), [svc()]).list, [svc()])
})

test('an event that arrives while a list fetch is in flight wins over its older response (review I2)', () => {
  let st = servicesFetched(servicesInit('A'), { conv: 'A', seq: 0 }, [svc({ state: 'starting' })])
  const t = fetchStart(st)
  st = servicesEvent(st, 'A', { id: 's1', state: 'running' }).store
  st = servicesFetched(st, t, [svc({ state: 'starting' }), svc({ id: 's2', state: 'starting' })])
  assert.deepEqual(st.list.map((s) => [s.id, s.state]), [['s1', 'running'], ['s2', 'starting']])
})

test('an older fetch landing after a newer one is dropped; an unknown id asks for the list again', () => {
  let st = servicesInit('A')
  const old = fetchStart(st)
  const r = servicesEvent(st, 'A', { id: 's9', state: 'starting' })
  assert.equal(r.unknown, true)
  st = r.store
  st = servicesFetched(st, fetchStart(st), [svc({ id: 's9', state: 'running' })])
  assert.equal(servicesFetched(st, old, []), st)
  assert.deepEqual(st.list.map((s) => s.state), ['running'])
})

test('two fetches with the same event number: the one started first never wins over the later one (Task 6 review)', () => {
  let st = servicesInit('A')
  const first = fetchStart(st)
  const second = fetchStart(st)
  st = servicesFetched(st, second, [svc({ state: 'running' })])
  assert.equal(servicesFetched(st, first, [svc({ state: 'starting' })]), st)
  assert.deepEqual(st.list.map((s) => s.state), ['running'])
  // In start order both apply.
  let in2 = servicesFetched(servicesInit('A'), first, [svc({ state: 'starting' })])
  in2 = servicesFetched(in2, second, [svc({ state: 'running' })])
  assert.deepEqual(in2.list.map((s) => s.state), ['running'])
})

test('the sidebar dot: only a service in state running counts', () => {
  assert.equal(runningLabel([svc({ state: 'starting' }), svc({ id: 's2', state: 'stopped' }), svc({ id: 's3', state: 'not-listening' }), svc({ id: 's4', state: 'failed' })]), null)
  assert.equal(runningLabel([svc({ state: 'stopped' }), svc({ id: 's2', state: 'running' })]), '1 service running')
})

test('the sidebar dot label counts the running services, and is null with none', () => {
  assert.equal(runningLabel([]), null)
  assert.equal(runningLabel([svc({ state: 'starting' })]), null)
  assert.equal(runningLabel([svc(), svc({ id: 's2', state: 'failed' })]), '1 service running')
  assert.equal(runningLabel([svc(), svc({ id: 's2' }), svc({ id: 's3', state: 'stopped' })]), '2 services running')
})
