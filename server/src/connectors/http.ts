/** One call to a vendor API. Every failure becomes a short sentence a Magus or the user can read; credentials never appear in it. */
export interface Init {
  method?: string
  headers?: Record<string, string>
  body?: unknown
}

export async function request(service: string, url: string, init: Init, opts: { timeoutMs?: number } = {}): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? 15_000
  let res: Response
  try {
    res = await fetch(url, {
      method: init.method ?? 'GET',
      headers: { accept: 'application/json', ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}), ...init.headers },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    const name = (err as Error).name
    if (name === 'TimeoutError' || name === 'AbortError') throw new Error(`${service} did not answer in ${timeoutMs / 1000} s`)
    throw new Error(`${service} is unreachable: ${(err as { cause?: { code?: string } }).cause?.code ?? (err as Error).message}`)
  }
  const text = await res.text()
  if (res.ok) return text ? JSON.parse(text) : null
  throw errorFor(service, res.status, text)
}

/** The readable error for a failed vendor response (also used by calls that cannot go through request(), e.g. uploads). */
export function errorFor(service: string, status: number, text: string): Error {
  if (status === 401 || status === 403) return new Error(`${service} refused the credentials`)
  if (status === 404) return new Error(`${service}: not found (404)`)
  if (status === 429) return new Error(`${service}: rate limited (429), try again later`)
  return new Error(`${service}: ${status} ${vendorMessage(text)}`.trim())
}

/** The vendor's own error text, when its body has one (Jira errorMessages/errors, Notion message, GraphQL errors). */
function vendorMessage(text: string): string {
  try {
    const b = JSON.parse(text) as Record<string, unknown>
    const parts: string[] = []
    if (Array.isArray(b.errorMessages)) parts.push(...(b.errorMessages as string[]))
    if (b.errors && typeof b.errors === 'object' && !Array.isArray(b.errors)) parts.push(...Object.entries(b.errors).map(([k, v]) => `${k}: ${v}`))
    if (Array.isArray(b.errors)) parts.push(...(b.errors as Array<{ message?: string }>).map((e) => e.message ?? ''))
    if (typeof b.message === 'string') parts.push(b.message)
    return parts.filter(Boolean).join('; ').slice(0, 300)
  } catch {
    return text.slice(0, 200)
  }
}
