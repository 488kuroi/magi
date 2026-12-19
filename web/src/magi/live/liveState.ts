// Small pieces of the console state useMagi rebuilds from the event replay (kept here so they can be tested without React).
import { t, tn } from '../../i18n/index.ts'
import type { ConsoleEntry } from '../consoleMock'
import type { MagusId } from '../types'

/** A `result` adds that turn's cost to the Magus's total (W-02: it replaced it, so the bar showed only the last turn). */
export function addCost(cost: Record<MagusId, number>, m: MagusId, n: number): Record<MagusId, number> {
  return Number.isFinite(n) ? { ...cost, [m]: cost[m] + n } : cost
}

/** A `start-failed` event (server S-05): one line per Magus, the newest replacing that Magus's previous one. */
export function startFailed(entries: ConsoleEntry[], m: MagusId, text: string): ConsoleEntry[] {
  return [...started(entries, m), { kind: 'system', text, startFailed: m }]
}

/** That Magus started (its `agent` event): its failed-start line goes. */
export function started(entries: ConsoleEntry[], m: MagusId): ConsoleEntry[] {
  return entries.some((e) => e.kind === 'system' && e.startFailed === m) ? entries.filter((e) => !(e.kind === 'system' && e.startFailed === m)) : entries
}

/** Files uploaded before a later upload or the message itself failed (W-16): saved in the Conversation, never sent. */
export const unsentNotice = (n: number) => tn('magi.unsent', n)

/** 2026-12-19 (user): the server's "<who> cost not available" lines are not shown; an agent that reports no price shows no cost label. */
export const hiddenSystemLine = (text: string) => / cost not available$/.test(text)

/** The DONE line of the SYS log: the cost only when the agent reported one (Codex reports 0). */
export const doneLine = (name: string, cost: number) =>
  cost > 0 ? t('magi.log.done', { name, cost: `$${cost.toFixed(3)}` }) : t('magi.log.doneNoCost', { name })

/**
 * What a retried merge starts over (spec 2026-12-18 retry merge): the failed turn's notices, FAILED verdict and marks, and (update
 * 2026-12-19) its service log, whose error line kept SYS at ERR after a retry that succeeded.
 */
export const retryReset = () => ({ verdict: null, outcome: {}, partial: null, failures: [] as { who: string; text: string }[], agreement: {}, log: [] as never[] })
