/** Order helpers for requests that can overlap. */

/** Runs each call only after the one before it has finished, in call order (a failure does not stop the queue). */
export function serial() {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn)
    tail = run.catch(() => undefined)
    return run
  }
}

/** Each call starts a request and returns a check that stays true only while no newer request has started. */
export function latest() {
  let n = 0
  return () => {
    const mine = ++n
    return () => mine === n
  }
}
