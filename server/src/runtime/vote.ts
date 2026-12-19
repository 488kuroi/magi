/** A score below this, or no valid score, blocks (ticket 08). */
export const STOP_BELOW = 50

export interface OperatorDecision { magus: string; action: string; as: string }

export function parseVote(text: unknown): { agreement: number; why: string } | null {
  try {
    const j = JSON.parse(String(text ?? '').match(/\{[\s\S]*\}/)?.[0] ?? '')
    const n = Math.round(Number(j.agreement))
    return Number.isFinite(n) && n >= 0 && n <= 100 ? { agreement: n, why: String(j.why ?? '') } : null
  } catch {
    return null
  }
}

/** What the operator approved or denied, per action, naming the Magi (e.g. "node --test .: approved for MELCHIOR; denied for BALTHASAR, CASPER"). */
export function decisionsOf(decisions: OperatorDecision[]): string {
  if (!decisions.length) return ''
  const byAction = new Map<string, Map<string, string[]>>()
  for (const d of decisions) {
    const per = byAction.get(d.action) ?? new Map<string, string[]>()
    per.set(d.as, [...(per.get(d.as) ?? []), d.magus.toUpperCase()])
    byAction.set(d.action, per)
  }
  const lines = [...byAction].map(([action, per]) => `${action}: ${[...per].map(([as, who]) => `${as} for ${who.join(', ')}`).join('; ')}`)
  return `\n<operator_decisions>\n${lines.join('\n')}\n</operator_decisions>`
}

/** The question each Magus gets to score the MAGI reply (from the live prototype, scoped to the current turn). */
export function voteAsk(answers: string, reply: string): string {
  return [
    "These are the final answers the Magi gave to the operator's question, and what the operator approved or denied to each Magus:",
    answers,
    'A Magus denied a step did not run it; another Magus may have been allowed the same step. That is not a disagreement about facts.',
    'Judge the reply against these answers only: earlier turns of this Conversation are not part of it.',
    'This is the single reply MAGI gave the operator, merged from those answers:',
    `<reply>\n${reply}\n</reply>`,
    "From your role's perspective, how far do you accept it, from 0 (not at all) to 100 (fully)?",
    'Do not use any tool. Answer ONLY with JSON: {"agreement": <0-100>, "why": "<one short sentence>"}',
  ].join('\n')
}
