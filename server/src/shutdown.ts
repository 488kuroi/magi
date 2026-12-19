export type Step = [name: string, run: () => Promise<unknown>]

/**
 * Soft kill: runs each shutdown step in order, logging a failure and moving on to the next.
 * Past the deadline the remaining steps are abandoned. Resolves the exit code: 0 if everything closed cleanly, 1 otherwise.
 */
export async function shutdown(steps: Step[], opts: { deadlineMs: number; log: (line: string) => void }): Promise<number> {
  let code = 0
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<'late'>((r) => (timer = setTimeout(() => r('late'), opts.deadlineMs)))
  const all = (async () => {
    for (const [name, run] of steps) {
      try {
        await run()
      } catch (err) {
        code = 1
        opts.log(`shutdown: ${name} failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  })()
  if ((await Promise.race([all.then(() => 'done' as const), late])) === 'late') {
    code = 1
    opts.log(`shutdown: did not finish in ${opts.deadlineMs / 1000} s, exiting anyway`)
  }
  clearTimeout(timer)
  return code
}
