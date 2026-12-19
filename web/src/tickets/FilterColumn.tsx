import { t } from '../i18n/index.ts'
import { DEFAULT_FILTER, isChecked, isDefault, toggle, TRACKER_NAME, type FilterOptions, type TicketFilter } from './filter'

function Box({ label, note, checked, onChange }: { label: string; note?: string; checked: boolean; onChange: () => void }) {
  return (
    <label className="tk-box">
      <input type="checkbox" checked={checked} onChange={onChange} />
      <span className="tk-box-label">{label}</span>
      {note && <span className="tk-box-note">{note}</span>}
    </label>
  )
}

/** The filter column: Quick, Tracker (with counts), Tracker project, Status, then Reset filters. */
export function FilterColumn({ filter: f, opts, onChange }: { filter: TicketFilter; opts: FilterOptions | null; onChange: (f: TicketFilter) => void }) {
  const reset = (
    <button type="button" className="tk-btn" disabled={isDefault(f)} onClick={() => onChange(DEFAULT_FILTER)}>
      {t('tickets.resetFilters')}
    </button>
  )
  // Reset stays reachable even when the options cannot load, so a bad saved filter can always be cleared.
  if (!opts)
    return (
      <div className="tk-filters">
        <p className="tk-dim">{t('tickets.loadingFilters')}</p>
        {reset}
      </div>
    )
  const trackers = opts.trackers.map((x) => x.source)
  const projects = opts.projects.map((p) => p.id)
  const statuses = opts.statuses.map((s) => s.name)
  const open = opts.statuses.filter((s) => !s.closed).map((s) => s.name)
  return (
    <div className="tk-filters">
      <fieldset>
        <legend>{t('tickets.quick')}</legend>
        <Box label={t('tickets.assignedToMe')} checked={f.mine} onChange={() => onChange({ ...f, mine: !f.mine })} />
        <Box label={t('tickets.unassigned')} checked={f.unassigned} onChange={() => onChange({ ...f, unassigned: !f.unassigned })} />
      </fieldset>
      <fieldset>
        <legend>{t('tickets.tracker')}</legend>
        {opts.trackers.map((tr) => (
          <Box
            key={tr.source}
            label={TRACKER_NAME[tr.source]}
            note={tr.error ? t('tickets.trackerError') : tr.approximate ? t('tickets.about', { count: tr.count }) : String(tr.count)}
            checked={isChecked(f, 'trackers', tr.source, opts)}
            onChange={() => onChange(toggle(f, 'trackers', tr.source, trackers))}
          />
        ))}
        {opts.trackers
          .filter((tr) => tr.error)
          .map((tr) => (
            <p key={tr.source} className="tk-err">
              {tr.error}
            </p>
          ))}
        {!opts.trackers.length && <p className="tk-dim">{t('tickets.noTracker')}</p>}
      </fieldset>
      {opts.projects.length > 0 && (
        <fieldset>
          <legend>{t('tickets.trackerProject')}</legend>
          {opts.projects.map((p) => (
            <Box
              key={p.id}
              label={p.name}
              note={`${TRACKER_NAME[p.source]} · ${p.key}`}
              checked={isChecked(f, 'projects', p.id, opts)}
              onChange={() => onChange(toggle(f, 'projects', p.id, projects))}
            />
          ))}
        </fieldset>
      )}
      {opts.statuses.length > 0 && (
        <fieldset>
          <legend>{t('tickets.status')}</legend>
          {opts.statuses.map((s) => (
            <Box
              key={s.name}
              label={s.name}
              note={s.closed ? t('tickets.closed') : undefined}
              checked={isChecked(f, 'statuses', s.name, opts)}
              onChange={() => onChange(toggle(f, 'statuses', s.name, statuses, open))}
            />
          ))}
        </fieldset>
      )}
      {reset}
    </div>
  )
}
