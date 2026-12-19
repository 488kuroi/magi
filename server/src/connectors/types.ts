/** A vendor client built from one Connector's secret. It never returns or logs the secret. */
export interface Client {
  /** Checks the credentials and returns what the Connectors page shows about the account. */
  verify(): Promise<Record<string, unknown>>
  /** Runs one operation (a tool name without its service prefix) and returns plain text for the Magus. */
  run(op: string, args: Record<string, unknown>): Promise<string>
}

export const str = (args: Record<string, unknown>, name: string): string => {
  const v = args[name]
  if (typeof v !== 'string' || !v.trim()) throw new Error(`missing "${name}"`)
  return v.trim()
}
export const opt = (args: Record<string, unknown>, name: string): string | undefined => {
  const v = args[name]
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}
export const limit = (args: Record<string, unknown>, dflt = 25, max = 100): number => {
  const n = Number(args.limit)
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : dflt
}
export const unknownOp = (service: string, op: string): never => {
  throw new Error(`${service}: unknown operation "${op}"`)
}
