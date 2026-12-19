export type MagusId = 'melchior' | 'balthasar' | 'casper'

/**
 * What one Magus is doing right now. `waiting` = finished, waiting for the other two (nothing
 * needed from the operator). `input` = needs an answer from the operator.
 */
export type MagusStatus = 'idle' | 'working' | 'waiting' | 'input' | 'failed' | 'pass' | 'unmerged' | 'blocked' | 'offline'

/**
 * The operation MAGI is performing right now. Drives the two kanji headers,
 * so the display reads as a live translation of what is happening.
 */
/** `partial`: the vote passed among fewer than three Magi (the others could not vote): an answer, not the trio's decision. */
/** `vote-failed` (2026-12-08): the turn ended negative because a Magus failed or was interrupted (merge failed, turn error), not because one objected. */
export type Operation = 'standby' | 'deliberating' | 'priority' | 'approved' | 'partial' | 'rejected' | 'vote-failed' | 'awaiting' | 'failed'

export interface MagusView {
  id: MagusId
  name: string
  number: 1 | 2 | 3
  role: string
  /** Coding-agent program the Magus runs on, e.g. Claude Code. */
  agent: string
  /** Company holding the API key, e.g. Anthropic. */
  provider: string
  model: string
  status: MagusStatus
  /** Context window used, 0..1. null = the agent does not expose it (shown as N/A). */
  contextUsed: number | null
  tokens: number | null
  lastCheckpoint: string | null
  /** How far this Magus accepts the chosen solution, 0..100. Present only after convergence. */
  agreement?: number
}

export type ServiceLevel = 'ok' | 'warn' | 'err'

export interface ServiceMessage {
  time: string
  text: string
  level: ServiceLevel
}
