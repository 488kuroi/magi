import { errorFor } from '../connectors/http.js'

const LONG = 120_000

/** A vendor call that is not JSON-in/JSON-out (uploads, downloads). Failures read like request()'s. */
export async function rawFetch(service: string, url: string, init: RequestInit, timeoutMs = LONG): Promise<Response> {
  let res: Response
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    const name = (err as Error).name
    if (name === 'TimeoutError' || name === 'AbortError') throw new Error(`${service} did not answer in ${timeoutMs / 1000} s`)
    throw new Error(`${service} is unreachable: ${(err as { cause?: { code?: string } }).cause?.code ?? (err as Error).message}`)
  }
  if (res.ok || (res.status >= 300 && res.status < 400)) return res
  throw errorFor(service, res.status, await res.text())
}

/**
 * Downloads a tracker file with the credential, following redirects by hand: the credential goes only to the
 * first URL (already checked to be the tracker's own file host); a redirect target gets no credential.
 */
export async function downloadFile(service: string, url: string, auth: Record<string, string>): Promise<{ name: string; type: string; bytes: Buffer }> {
  let current = url
  let headers: Record<string, string> = auth
  for (let hop = 0; hop < 4; hop++) {
    const res = await rawFetch(service, current, { headers, redirect: 'manual' })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) throw new Error(`${service}: redirect without a location`)
      current = new URL(loc, current).toString()
      headers = {}
      continue
    }
    const type = res.headers.get('content-type') ?? 'application/octet-stream'
    const cd = res.headers.get('content-disposition') ?? ''
    const m = /filename\*=UTF-8''([^;]+)/i.exec(cd) ?? /filename="?([^";]+)"?/i.exec(cd)
    let name = m ? m[1]! : decodeURIComponent(new URL(url).pathname.split('/').pop() || 'file')
    try {
      name = decodeURIComponent(name)
    } catch {
      /* keep as is */
    }
    return { name, type, bytes: Buffer.from(await res.arrayBuffer()) }
  }
  throw new Error(`${service}: too many redirects`)
}
