import { t } from '../../i18n/index.ts'

/**
 * The home's notice when a Magus's turn or the Synthesizer fails (2026-12-08): the cause in plain words. Pure: classifies the error
 * text the server stored. A vendor is named only when the error names it; never a key or a secret.
 */
export type FailureCause = 'credit' | 'auth' | 'rate-limit' | 'overloaded' | 'other'

/** Billing first: Anthropic sends its credit error as a 400 invalid_request_error. */
export function failureCause(text: string): FailureCause {
  if (/credit balance|billing/i.test(text)) return 'credit'
  if (/\b401\b|invalid x-api-key|authentication_error/i.test(text)) return 'auth'
  if (/\b429\b|rate_limit|rate limit/i.test(text)) return 'rate-limit'
  if (/\b529\b|overloaded/i.test(text)) return 'overloaded'
  return 'other'
}

/** Only the vendors the error itself names. */
function vendorOf(text: string): string | null {
  if (/anthropic/i.test(text)) return 'Anthropic'
  if (/openai/i.test(text)) return 'OpenAI'
  if (/gemini|google/i.test(text)) return 'Google'
  return null
}

/** API keys, bearer tokens and long opaque strings become [redacted]. */
function redact(text: string): string {
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{6,}|AIza[0-9A-Za-z_-]{10,})/g, '[redacted]')
    .replace(/\b(Bearer|x-api-key[:=]?)\s+[^\s"',]+/gi, '$1 [redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
}

/** The vendor's own message: the "Turn ended: <subtype> · " prefix and a JSON error wrapper dropped, cut short. */
function shortMessage(text: string): string {
  let t = text.replace(/^Turn ended: [^·]*· /, '')
  const m = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(t)
  if (m) t = m[1]
  t = redact(t.replace(/\s+/g, ' ').trim())
  return t.length > 160 ? `${t.slice(0, 159)}…` : t
}

/** `who`: MELCHIOR, BALTHASAR, CASPER or Synthesizer; `text`: the stored failure text. */
export function vendorNotice(who: string, text: string, names?: string): string {
  const vendor = vendorOf(text)
  // Several failures with one cause (groupNotices): the names that hit it head the line.
  const head = names ?? vendor ?? who
  switch (failureCause(text)) {
    case 'credit':
      return vendor === 'Anthropic' && names === undefined
        ? t('magi.vendor.creditAnthropic')
        : t(names === undefined ? 'magi.vendor.creditAccount' : 'magi.vendor.creditOrg', { head })
    case 'auth':
      return t('magi.vendor.auth', { head, who: names ?? who })
    case 'rate-limit':
      return t('magi.vendor.rate', { head })
    case 'overloaded':
      return t('magi.vendor.overloaded', { head })
    default:
      return t('magi.vendor.failed', { who, message: shortMessage(text) })
  }
}

/**
 * The notice of a stored "Synthesizer failed…" line, or null for any other line. The server names the agent the Synthesizer ran on
 * (spec 2026-12-09-synthesizer-any-agent): "Synthesizer failed (<agent>): <message>"; an older line has no agent.
 */
export function synthNotice(text: string): string | null {
  const m = /^Synthesizer failed(?: \(([^)]+)\))?: /.exec(text)
  if (!m) return null
  return vendorNotice(m[1] ? `Synthesizer (${m[1]})` : 'Synthesizer', text.slice(m[0].length))
}

/** The agent and stored text of a "Synthesizer failed…" line, or null for any other line. */
export function synthFailure(text: string): { who: string; text: string } | null {
  const m = /^Synthesizer failed(?: \(([^)]+)\))?: /.exec(text)
  return m ? { who: m[1] ? `Synthesizer (${m[1]})` : 'Synthesizer', text: text.slice(m[0].length) } : null
}

const nameOf = (who: string) => (who.startsWith('Synthesizer') ? t('magi.vendor.the', { who }) : who)

/**
 * 2026-12-18: the notices of one turn's failures. Failures with the same vendor cause (credit, auth, rate limit, overloaded) show
 * once, naming who hit it ("MELCHIOR and the Synthesizer: …"); an unclassified failure keeps its own line. Order: first failure first.
 */
export function groupNotices(failures: Array<{ who: string; text: string }>): string[] {
  const groups: Array<{ cause: FailureCause; who: string[]; first: { who: string; text: string } }> = []
  for (const f of failures) {
    const cause = failureCause(f.text)
    const g = cause === 'other' ? undefined : groups.find((x) => x.cause === cause)
    if (!g) groups.push({ cause, who: [f.who], first: f })
    else if (!g.who.includes(f.who)) g.who.push(f.who)
  }
  const out = groups.map((g) => {
    if (g.who.length === 1) return vendorNotice(g.first.who, g.first.text)
    const names = g.who.map(nameOf)
    const label = t('magi.vendor.and', { list: names.slice(0, -1).join(', '), last: names[names.length - 1]! })
    return vendorNotice(g.first.who, g.first.text, label)
  })
  return out.filter((n, i) => out.indexOf(n) === i)
}
