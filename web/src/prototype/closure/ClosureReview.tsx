// PROTOTYPE (ticket 17, variant B chosen): the Ticket-closure review is the final "proceed or stop?" step,
// shown as a sheet over the home after a passing verdict. Click outside or "Hide" folds it into a button.
import { useState } from 'react'
import type { MagusId } from '../../magi/types'
import { ALWAYS_KEPT, ARTIFACTS, JOBS, ON_PROCEED, TICKET, type ClosureApi, type ClosureJob, type JobChoice } from './closureMock'
import './closure.css'

const KIND: Record<ClosureJob['kind'], string> = { process: 'PROCESS', container: 'CONTAINER', cron: 'CRON' }
const who = (id: MagusId) => id.toUpperCase()

function JobToggle({ j, api }: { j: ClosureJob; api: ClosureApi }) {
  const v = api.jobs[j.id]
  const pick = (c: JobChoice) => () => api.setJob(j.id, c)
  return (
    <span className="cl-seg" role="radiogroup" aria-label={`${j.what}: stop or leave running`}>
      <button role="radio" aria-checked={v === 'stop'} onClick={pick('stop')}>Stop</button>
      <button role="radio" aria-checked={v === 'leave'} onClick={pick('leave')}>Leave running</button>
    </span>
  )
}

function Done({ api }: { api: ClosureApi }) {
  return (
    <div className={`cl-done ${api.done === 'proceed' ? 'is-ok' : 'is-ko'}`}>
      {api.done === 'proceed' ? (
        <>Ticket {TICKET.key} closed. {api.kept.length} Artifacts kept, {api.dropped.length} deleted.</>
      ) : (
        <>Stopped. The Ticket stays open as BLOCKED; nothing was deleted or stopped.</>
      )}{' '}
      <button className="cx-link" onClick={api.reset}>Reset prototype</button>
    </div>
  )
}

function Actions({ api }: { api: ClosureApi }) {
  return (
    <div className="cl-actions">
      <button className="cx-btn cx-btn--primary" disabled={api.undecided > 0} onClick={() => api.finish('proceed')}>
        Proceed and close {TICKET.key}
      </button>
      <button className="cx-btn" onClick={() => api.finish('stop')}>Stop</button>
      {api.undecided > 0 && <span className="cl-hint">Choose stop or leave for {api.undecided} job{api.undecided > 1 ? 's' : ''} first.</span>}
    </div>
  )
}

export function ClosureReview({ api }: { api: ClosureApi }) {
  const [open, setOpen] = useState(true)
  if (!open)
    return (
      <button className="cl-b-reopen cx-btn cx-btn--primary" onClick={() => setOpen(true)}>
        Closure review · {TICKET.key}
      </button>
    )
  return (
    <div className="cl-b-scrim" onClick={(e) => e.target === e.currentTarget && setOpen(false)}>
      <section className="cl-b" aria-label="Ticket-closure review">
        <header className="cl-b-head">
          <span>
            CLOSE TICKET <span className="cx-key">{TICKET.key}</span> <span className="cl-dim">· {TICKET.title}</span>
          </span>
          <button className="cx-link" onClick={() => setOpen(false)}>Hide</button>
        </header>
        {api.done ? (
          <Done api={api} />
        ) : (
          <>
            <div className="cl-b-cols">
              <div className="cl-b-col">
                <h3>Artifacts</h3>
                <table className="cl-b-table">
                  <tbody>
                    {ARTIFACTS.map((a) => (
                      <tr key={a.id} className={api.keep[a.id] ? '' : 'is-drop'}>
                        <td>
                          <code>{a.path}</code>
                          <div className="cl-dim cl-small">
                            {a.size} · {a.at} · {who(a.by)}
                          </div>
                          {a.keepReason && <div className="cl-reason">“{a.keepReason}”</div>}
                        </td>
                        <td className="cl-b-act">
                          <span className="cl-seg">
                            <button aria-pressed={api.keep[a.id]} onClick={() => api.setKeep(a.id, true)}>Keep</button>
                            <button aria-pressed={!api.keep[a.id]} onClick={() => api.setKeep(a.id, false)}>Delete</button>
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="cl-b-col">
                <h3>Background jobs</h3>
                <ul className="cl-b-jobs">
                  {JOBS.map((j) => (
                    <li key={j.id} className={api.jobs[j.id] ? '' : 'is-open'}>
                      <div>
                        <span className="cl-kind">{KIND[j.kind]}</span> <b>{j.what}</b>
                      </div>
                      <code className="cl-small">{j.detail}</code>
                      <div className="cl-dim cl-small">
                        Started by {who(j.by)} at {j.since}
                      </div>
                      <JobToggle j={j} api={api} />
                    </li>
                  ))}
                </ul>
              </div>
              <div className="cl-b-col">
                <h3>MAGI does on its own</h3>
                <ul className="cl-b-auto">
                  {ON_PROCEED.map((t) => <li key={t}>{t}</li>)}
                </ul>
                <h3>Always kept</h3>
                <ul className="cl-b-auto">
                  {ALWAYS_KEPT.map((t) => <li key={t}>{t}</li>)}
                </ul>
              </div>
            </div>
            <footer className="cl-b-foot">
              <span className="cl-dim">
                {api.kept.length} kept · {api.dropped.length} deleted · {JOBS.length - api.undecided}/{JOBS.length} jobs decided
              </span>
              <Actions api={api} />
            </footer>
          </>
        )}
      </section>
    </div>
  )
}
