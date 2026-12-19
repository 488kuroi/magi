export type SendMode = 'send' | 'queue' | 'idle'

/**
 * What the composer's send button does: during a turn it queues the message (sent when the turn ends); with nothing to send it is
 * off. Stopping the Magi is the composer's own STOP button, never this one.
 */
export function sendMode(s: { hasContent: boolean; running: boolean }): SendMode {
  if (s.hasContent) return s.running ? 'queue' : 'send'
  return 'idle'
}
