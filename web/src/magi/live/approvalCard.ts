/** One approval event from the server → the card the approval sheet shows (a Magus's tool call, or MAGI's own question). */
import type { ApprovalKind, ApprovalRequest } from '../../prototype/approvals/approvalMock'
import type { MagusId } from '../types'

const kindOf = (tool: string): ApprovalKind => (tool === 'Bash' ? 'bash' : ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool) ? 'edit' : 'other')

export function cardOf(e: { [k: string]: unknown }): ApprovalRequest {
  return {
    id: String(e.id),
    magus: e.magus as MagusId,
    ticket: 'LIVE',
    kind: kindOf(String(e.tool)),
    action: String(e.action),
    reason: String(e.reason),
    impact: String(e.impact),
    alternative: String(e.alternative),
    time: e.t as string,
    group: String(e.group),
  }
}
