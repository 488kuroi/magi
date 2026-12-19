// PROTOTYPE (ticket 17): Ticket-closure review. Mock data and in-memory choices only.
import { useState } from 'react'
import type { MagusId } from '../../magi/types'

export interface ClosureArtifact {
  id: string
  path: string
  size: string
  at: string
  by: MagusId
  /** Set when the Magus flagged it to keep in its Report. */
  keepReason?: string
}

export type JobKind = 'process' | 'container' | 'cron'

export interface ClosureJob {
  id: string
  kind: JobKind
  what: string
  detail: string
  by: MagusId
  since: string
}

export const TICKET = { key: 'AG-3023', title: 'CSV export writes timestamps in UTC without offset', tracker: 'Jira' }

export const ARTIFACTS: ClosureArtifact[] = [
  { id: 'r1', path: 'measurements/dst-2026-10-26-rows.csv', size: '41 KB', at: 'Today 03:12', by: 'casper', keepReason: 'Reference for the DST acceptance criterion: the 25 rows of 26 Oct as exported.' },
  { id: 'r2', path: 'logs/export-before-after.log', size: '220 KB', at: 'Today 03:20', by: 'melchior', keepReason: 'Before/after of the export job, useful if billing reports a regression.' },
  { id: 'r3', path: 'scratch/tz-probe.mjs', size: '2 KB', at: 'Today 02:58', by: 'melchior' },
  { id: 'r4', path: 'test-output/run-0312.txt', size: '18 KB', at: 'Today 03:12', by: 'casper' },
  { id: 'r5', path: 'scratch/billing-job-replay.json', size: '9 KB', at: 'Today 03:05', by: 'balthasar' },
]

export const JOBS: ClosureJob[] = [
  { id: 'j1', kind: 'process', what: 'vite dev server', detail: 'npm run dev -- --port 5180 · pid 48211', by: 'melchior', since: '02:41' },
  { id: 'j2', kind: 'container', what: 'postgres-export-test', detail: 'docker · postgres:17 · 112 MB RAM', by: 'balthasar', since: '02:47' },
  { id: 'j3', kind: 'cron', what: 'nightly export check', detail: '0 3 * * * node scripts/check-export.mjs', by: 'casper', since: '03:15' },
]

export const ALWAYS_KEPT = ['Evidence (tests, commands and outputs MAGI recorded)', 'The three Reports', 'Dissent and the comparison rounds']

export const ON_PROCEED = [
  'Branches magus/melchior, magus/balthasar, magus/casper become archive tags.',
  'Evidence and dissent are written to .magi/tickets/AG-3023.md and to the PR description.',
  'Throwaway Artifacts are deleted from this Project.',
]

export type JobChoice = 'stop' | 'leave'

export interface ClosureApi {
  keep: Record<string, boolean>
  setKeep: (id: string, v: boolean) => void
  jobs: Record<string, JobChoice | undefined>
  setJob: (id: string, v: JobChoice) => void
  undecided: number
  kept: ClosureArtifact[]
  dropped: ClosureArtifact[]
  done: null | 'proceed' | 'stop'
  finish: (how: 'proceed' | 'stop') => void
  reset: () => void
}

const initialKeep = () => Object.fromEntries(ARTIFACTS.map((a) => [a.id, !!a.keepReason]))

export function useClosure(onDone: (how: 'proceed' | 'stop', summary: string) => void): ClosureApi {
  const [keep, setKeepMap] = useState<Record<string, boolean>>(initialKeep)
  const [jobs, setJobs] = useState<Record<string, JobChoice | undefined>>({})
  const [done, setDone] = useState<null | 'proceed' | 'stop'>(null)
  const kept = ARTIFACTS.filter((a) => keep[a.id])
  const dropped = ARTIFACTS.filter((a) => !keep[a.id])
  const undecided = JOBS.filter((j) => !jobs[j.id]).length
  return {
    keep,
    setKeep: (id, v) => setKeepMap((m) => ({ ...m, [id]: v })),
    jobs,
    setJob: (id, v) => setJobs((m) => ({ ...m, [id]: v })),
    undecided,
    kept,
    dropped,
    done,
    finish: (how) => {
      setDone(how)
      const left = JOBS.filter((j) => jobs[j.id] === 'leave').length
      onDone(
        how,
        how === 'proceed'
          ? `TICKET ${TICKET.key} CLOSED · ${kept.length} ARTIFACTS KEPT · ${dropped.length} DELETED · ${JOBS.length - left} JOBS STOPPED · ${left} LEFT RUNNING`
          : `TICKET ${TICKET.key} STOPPED BY USER · NOTHING DELETED`,
      )
    },
    reset: () => {
      setKeepMap(initialKeep())
      setJobs({})
      setDone(null)
    },
  }
}

