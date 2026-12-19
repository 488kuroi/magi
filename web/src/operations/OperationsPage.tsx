// Settings > Operations (ticket 18): the operations history from the MAGI server (GET /api/operations), a timeline by day with kind
// filters and "only failures and warnings"; each event opens to its details. Newest first, older pages on demand.
import { useCallback, useEffect, useRef, useState } from 'react'
import { t } from '../i18n/index.ts'
import { byDay, byLabel, KIND_LABEL, KINDS, listOperations, PAGE_SIZE, timeOf, type Op, type OpKind, type Outcome } from './operationsApi'
import './operations.css'

function Badge({ o }: { o: Outcome }) {
  return <span className={`op-out op-out--${o}`}>{t(`operations.out.${o}`)}</span>
}

function Details({ op }: { op: Op }) {
  return (
    <dl className="op-dl">
      <div><dt>{t('operations.startedBy')}</dt><dd>{byLabel(op.by)}</dd></div>
      {op.details.map(([k, v], i) => (
        <div key={`${k}-${i}`}><dt>{k}</dt><dd>{v}</dd></div>
      ))}
    </dl>
  )
}

function Timeline({ ops }: { ops: Op[] }) {
  const [open, setOpen] = useState<string | null>(null)
  return (
    <ol className="op-tl">
      {byDay(ops).map(({ day, ops }) => (
        <li key={day} className="op-day">
          <h2>{day}</h2>
          <ul>
            {ops.map((o) => (
              <li key={o.id} className={`op-ev op-ev--${o.outcome}`}>
                <button className="op-ev-head" aria-expanded={open === o.id} onClick={() => setOpen(open === o.id ? null : o.id)}>
                  <span className="op-time">{timeOf(o.at)}</span>
                  <span className="op-ev-main">
                    <span><span className="op-kind">{KIND_LABEL[o.kind]}</span> {o.title}</span>
                  </span>
                  <Badge o={o.outcome} />
                </button>
                {open === o.id && (
                  <div className="op-more">
                    <Details op={o} />
                  </div>
                )}
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ol>
  )
}

/** "All" is checked when no single kind is; checking it clears the others, unchecking the last kind checks it again. */
function Filters({ kinds, setKinds, onlyProblems, setOnlyProblems }: { kinds: OpKind[]; setKinds: (k: OpKind[]) => void; onlyProblems: boolean; setOnlyProblems: (v: boolean) => void }) {
  const toggle = (k: OpKind) => setKinds(kinds.includes(k) ? kinds.filter((x) => x !== k) : [...kinds, k])
  return (
    <div className="op-filters" role="group" aria-label={t('operations.filter')}>
      <label className="op-chk">
        <input type="checkbox" checked={!kinds.length} onChange={() => setKinds([])} /> {t('operations.all')}
      </label>
      {KINDS.map((k) => (
        <label key={k.key} className="op-chk">
          <input type="checkbox" checked={kinds.includes(k.key)} onChange={() => toggle(k.key)} /> {k.label}
        </label>
      ))}
      <label className="op-chk op-check">
        <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} /> {t('operations.onlyProblems')}
      </label>
    </div>
  )
}

export function OperationsPage() {
  const [kinds, setKinds] = useState<OpKind[]>([])
  const [onlyProblems, setOnlyProblems] = useState(false)
  const [ops, setOps] = useState<Op[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  /** Each load's number: an answer for filters the user has since changed is dropped. */
  const seq = useRef(0)

  const load = useCallback(
    async (before?: string) => {
      const n = ++seq.current
      setLoading(true)
      setError(null)
      const r = await listOperations({ kinds, onlyProblems, limit: PAGE_SIZE, ...(before ? { before } : {}) })
      if (n !== seq.current) return
      setLoading(false)
      if ('error' in r) return setError(r.error)
      setOps((prev) => (before ? [...prev, ...r.items] : r.items))
      setNext(r.next)
    },
    [kinds, onlyProblems],
  )

  useEffect(() => {
    setOps([])
    setNext(null)
    void load()
  }, [load])

  const filtered = kinds.length > 0 || onlyProblems
  return (
    <div className="op-page">
      <header className="op-head">
        <h1>{t('operations.title')}</h1>
        <p>{t('operations.intro')}</p>
      </header>
      <Filters kinds={kinds} setKinds={setKinds} onlyProblems={onlyProblems} setOnlyProblems={setOnlyProblems} />
      {error && (
        <div className="op-error" role="alert">
          <span>{t('operations.loadError', { error })}</span>
          <button className="op-btn" onClick={() => void load(ops.length ? (next ?? undefined) : undefined)}>{t('operations.retry')}</button>
        </div>
      )}
      {ops.length > 0 && <Timeline ops={ops} />}
      {!ops.length && !error && !loading && (
        <p className="op-empty">{filtered ? t('operations.noMatch') : t('operations.none')}</p>
      )}
      {loading && <p className="op-empty">{t('operations.loading')}</p>}
      {next && !loading && !error && (
        <button className="op-btn op-older" onClick={() => void load(next)}>{t('operations.older')}</button>
      )}
    </div>
  )
}
