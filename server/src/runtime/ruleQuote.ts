import { relative, resolve, sep } from 'node:path'

/** Whitespace collapsed to single spaces, trimmed. */
const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
/** A sentence ends at `.`, `!` or `?` followed by a space and an uppercase letter, or at the end of a line (so `e.g. rm` is not a break). */
const sentencesOf = (line: string) => line.split(/(?<=[.!?]) +(?=\p{Lu})/u)
/** A list marker at the start of a line (`- `, `* `, `+ `, `1. `): a line may be quoted with or without it. */
const MARKER = /^(?:[-*+]|\d+[.)])\s+/

/**
 * Authorisation by a Magus's own rule (spec goal 5): true only when the whitespace-normalised `sentence` equals one whole
 * sentence of a line or one whole line of `specific` (the Magus's specific file, never the general one). A line counts with or without
 * its list marker. Plain text comparison: no AI, no cost. A fragment or an empty string is false.
 */
export function quotes(specific: string, sentence: string): boolean {
  const want = norm(sentence)
  if (!want) return false
  const found = new Set<string>()
  for (const raw of specific.split('\n')) {
    const line = norm(raw)
    if (!line) continue
    const bare = line.replace(MARKER, '')
    found.add(line)
    found.add(bare)
    for (const s of [...sentencesOf(line), ...sentencesOf(bare)]) found.add(s)
  }
  return found.has(want)
}

/** The argument that names what a non-shell call acts on, in this order: the first non-empty string among these keys. */
const MAIN = ['file_path', 'notebook_path', 'path', 'url', 'key', 'id', 'comment_id', 'name', 'query', 'pattern']

/**
 * Whether a `magi_declare` call names this tool call (the declaration binds to one call, spec goal 5). After whitespace normalisation:
 * - Bash: `call` is the command text;
 * - any other tool: `call` is the tool name (with or without `mcp__magi__`) plus a space and its main argument (MAIN; a path may be
 *   written as given or relative to the worktree); a tool without a main argument is named by the tool name alone.
 */
export function callMatches(call: string, tool: string, input: Record<string, unknown>, wt: string): boolean {
  const want = norm(call)
  if (!want) return false
  if (tool === 'Bash') return want === norm(String(input.command ?? ''))
  const names = [tool, ...(tool.startsWith('mcp__magi__') ? [tool.slice('mcp__magi__'.length)] : [])]
  const key = MAIN.find((k) => typeof input[k] === 'string' && (input[k] as string).trim())
  if (!key) return names.some((n) => norm(n) === want)
  const main = input[key] as string
  const values = [main]
  if (wt && main.startsWith('/')) {
    const root = resolve(wt)
    const p = resolve(main)
    if (p === root) values.push('.')
    else if (p.startsWith(root + sep)) values.push(relative(root, p))
  }
  return names.some((n) => values.some((v) => norm(`${n} ${v}`) === want))
}
