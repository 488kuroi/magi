import type { ExtTool } from '../mcps/client.js'

/**
 * Card decision for a tool of an external MCP in auto mode (spec goal 5), in this order:
 * 1. the server's hints: readOnlyHint passes, destructiveHint asks (readOnlyHint: false asks too: the server says it writes);
 * 2. no deciding hint: a name with a word that starts with a write-like word asks; a name whose first word is a read-like word passes;
 * 3. anything else asks.
 * A server that declares a tool falsely is the server's fault (spec goal 5).
 */
/**
 * The words of spec goal 5 plus the ruling of Task 10 fix round 3. A write-like word matches as a prefix of any token
 * (`create*`, `deployment` → `deploy`, `settings` → `set`): when in doubt, it asks.
 */
const WRITE = [
  'create', 'update', 'delete', 'remove', 'deploy', 'run', 'exec', 'send', 'put', 'post',
  'destroy', 'drop', 'write', 'set', 'move', 'rename', 'truncate', 'purge', 'wipe', 'erase', 'kill', 'insert', 'upload', 'patch', 'modify',
  'add', 'apply', 'push', 'merge', 'publish', 'approve', 'cancel', 'revoke', 'grant', 'invite', 'transfer', 'pay', 'charge', 'refund', 'archive',
  // Ruling, Task 10 fix round 4.
  'eval', 'shutdown', 'restart', 'terminate', 'unlink', 'stop', 'start', 'reset', 'clear', 'flush', 'revert', 'rollback', 'import', 'export', 'sync',
  // Ruling D1 (minors batch D): permission, power and switch words, and SQL anywhere in the name (`get_sql`, `sqlite_read`).
  'chmod', 'chown', 'reboot', 'disable', 'enable', 'sql',
]
const READ = new Set(['get', 'list', 'search', 'read', 'describe', 'fetch'])

/** The words of a tool name: `jira__createIssue` → create, issue (the `<mcpName>__` part is left out). */
function wordsOf(name: string): string[] {
  const i = name.lastIndexOf('__')
  const tool = i < 0 ? name : name.slice(i + 2)
  return tool
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

export function extDecision(name: string, hints: ExtTool['annotations'] | null): 'pass' | 'ask' {
  // A non-ASCII character could hide a word from the lists (`ünlink`): it asks, before the hints (ruling, fix round 4; fail closed).
  if (/[^\x00-\x7F]/.test(name)) return 'ask'
  if (hints?.readOnlyHint === true) return 'pass'
  if (hints?.destructiveHint === true || hints?.readOnlyHint === false) return 'ask'
  const words = wordsOf(name)
  // Fix round M1: `sql` and these verbs are looked for in the raw lowercase name too, so a camelCase split or a prefix cannot hide them.
  const raw = name.toLowerCase()
  if (!words.length || /sql|chmod|chown|reboot|disable|enable/.test(raw) || words.some((w) => WRITE.some((x) => w.startsWith(x)))) return 'ask'
  return READ.has(words[0]) ? 'pass' : 'ask'
}
