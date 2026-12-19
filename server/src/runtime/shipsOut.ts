// Spec 2026-12-08-requirements-watcher: while a Ticket notice waits, a Magus's shell command that pushes or deploys shows an approval
// card in auto mode too. A plain word classifier over each command of a shell line (split on && || ; | and newlines): the program and
// its sub-command, never an argument's text. Erring toward a card is the safe side; a command it misses runs as before (its mode decides).

const SEP = /&&|\|\||[;|\n]/
/** Program → sub-commands that ship something out (`*` = any call of the program, except `except`). */
const RULES: Record<string, { subs: string[] } | { any: true; except: string[] }> = {
  git: { subs: ['push'] },
  docker: { subs: ['push'] },
  podman: { subs: ['push'] },
  kubectl: { subs: ['apply', 'create', 'replace', 'patch', 'delete', 'rollout', 'scale', 'set'] },
  helm: { subs: ['install', 'upgrade', 'uninstall', 'rollback'] },
  terraform: { subs: ['apply', 'destroy'] },
  tofu: { subs: ['apply', 'destroy'] },
  pulumi: { subs: ['up', 'destroy'] },
  netlify: { subs: ['deploy'] },
  fly: { subs: ['deploy'] },
  flyctl: { subs: ['deploy'] },
  firebase: { subs: ['deploy'] },
  wrangler: { subs: ['deploy', 'publish'] },
  serverless: { subs: ['deploy'] },
  sls: { subs: ['deploy'] },
  railway: { subs: ['up', 'deploy'] },
  heroku: { subs: ['deploy', 'releases:rollback'] },
  vercel: { any: true, except: ['dev', 'env', 'login', 'logout', 'logs', 'ls', 'list', 'whoami', 'link', 'pull', 'build', 'inspect', 'help'] },
}
/** gh: two-word sub-commands. */
const GH = ['release create', 'workflow run', 'pr merge', 'run rerun']
const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun']
const SHIP_SCRIPT = /^(deploy|release|publish)([:-]|$)/

/** The words of one command, quoted text dropped (an argument is never read as a sub-command). */
const words = (cmd: string): string[] =>
  cmd
    .replace(/"[^"]*"|'[^']*'/g, ' "" ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)

/** Program options that take a value before the sub-command (`git -C dir push`). */
const VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '-n', '--namespace', '--context', '--prefix', '--cwd', '--dir', '--filter'])

function shipsOut(cmd: string): boolean {
  const w = words(cmd)
  // Leading `VAR=x`, `sudo`, `env`, `npx`, `exec` do not name the program.
  while (w.length && (/^\w+=/.test(w[0]!) || ['sudo', 'env', 'npx', 'exec', 'command', 'time'].includes(w[0]!))) w.shift()
  const prog = (w.shift() ?? '').split('/').pop()!
  const args: string[] = []
  for (let i = 0; i < w.length; i++) {
    const a = w[i]!
    if (VALUE_OPTS.has(a)) i++
    else if (!a.startsWith('-')) args.push(a)
  }
  const sub = args[0] ?? ''
  if (prog === 'gh') return GH.includes(`${args[0]} ${args[1]}`)
  if (PACKAGE_MANAGERS.includes(prog)) {
    if (sub === 'publish' || sub === 'deploy') return true
    const script = sub === 'run' || sub === 'run-script' ? args[1] ?? '' : sub
    return SHIP_SCRIPT.test(script)
  }
  const r = RULES[prog]
  if (!r) return false
  return 'any' in r ? !r.except.includes(sub) : r.subs.includes(sub)
}

/** Whether any command of this shell line pushes or deploys. */
export const pushesOrDeploys = (command: string): boolean => command.split(SEP).some(shipsOut)
