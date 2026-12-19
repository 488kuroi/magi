/** The Conversation's AUTO switch from its events: the last `auto` event, on when there is none (spec 2026-11-17-auto-mode). */
export function autoFrom(events: Array<{ type: string; on?: unknown }>): boolean {
  const last = events.findLast((e) => e.type === 'auto')
  return last ? last.on !== false : true
}
