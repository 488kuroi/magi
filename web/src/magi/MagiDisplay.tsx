import type { ReactNode } from 'react'
import { t } from '../i18n/index.ts'
import type { FileScope } from './fileScope'
import type { Attachment } from './attachments'
import { Composer } from './Composer'
import { DefragOverlay } from './DefragOverlay'
import { LABEL_ANCHOR, PLATE, SHAPES, VIEW_H, VIEW_W, toPoints } from './geometry'
import type { MagusId, MagusStatus, MagusView, Operation, ServiceMessage } from './types'
import { LensIcon } from '../shell/Icons'
import { agreementFigure, partialLabel } from './live/verdict'
import './magi.css'

/** Live headers: the two kanji translate the operation in progress. */
const HEADERS: Record<Operation, { left: string; right: string }> = {
  standby: { left: '待機', right: '準備' },
  deliberating: { left: '審議', right: '進行' },
  priority: { left: '個別', right: '質問' },
  approved: { left: '採決', right: '可決' },
  partial: { left: '採決', right: '部分' },
  rejected: { left: '採決', right: '否決' },
  'vote-failed': { left: '採決', right: '失敗' },
  failed: { left: '異常', right: '停止' },
  awaiting: { left: '入力', right: '要求' },
}

/** The two glosses under the kanji: the operation in progress, in the user's language. */
const glossOf = (op: Operation): [string, string] => [t(`magi.op.${op}.left`), t(`magi.op.${op}.right`)]
const statusText = (s: MagusStatus) => t(`magi.status.${s}`)

const CELL_COLOR: Record<MagusStatus, string> = {
  idle: 'var(--red)',
  working: 'var(--red)',
  waiting: 'var(--red)',
  input: 'var(--red)',
  failed: 'var(--red-deep)',
  pass: 'var(--green-deep)',
  unmerged: 'var(--amber)',
  blocked: 'var(--red-deep)',
  offline: 'var(--red)',
}

/** Overall state tints the green header lines; other operations keep the neutral green. */
const TONE: Record<Operation, string> = {
  standby: '',
  deliberating: '',
  priority: '',
  approved: 'band--ok',
  partial: 'band--wait',
  rejected: 'band--ko',
  'vote-failed': 'band--fail',
  awaiting: 'band--wait',
  failed: 'band--fail',
}

const SEED: Record<MagusId, number> = { melchior: 1, balthasar: 2, casper: 3 }

interface Props {
  magi: MagusView[]
  operation: Operation
  log: ServiceMessage[]
  selected: MagusId | null
  pinsFor: MagusId | null
  onMagus: (id: MagusId) => void
  onMagiWord: () => void
  onDetails: (id: MagusId) => void
  /** Desktop (update 2026-12-19): a double-click on a Magus opens its details; absent on mobile, where the pin opens them. */
  onMagusDetails?: (id: MagusId) => void
  onQuestion: (q: string, files: Attachment[], scope: FileScope) => void
  /** Live only: the composer's Queue (send during a turn) and STOP buttons. */
  running?: boolean
  canStop?: boolean
  onStop?: () => void
  /** NEW: a new Conversation on this Project, then opened; resolves to why not, or null. */
  onNew?: () => Promise<string | null>
  auto?: boolean
  onAuto?: (on: boolean) => void
  /** Live only: the last vote's PARTIAL marker (who did not vote and why), shown under the vote badge. */
  partial?: string | null
  /** Live only (2026-12-08): why a Magus's turn or the Synthesizer failed, in plain words (vendorNotice.ts); cleared by the next turn. */
  notices?: string[]
  console: ReactNode
}

export function MagiDisplay(p: Props) {
  const head = { ...HEADERS[p.operation], gloss: glossOf(p.operation) }
  const pass = p.magi.filter((m) => m.status === 'pass').length
  const blocked = p.magi.filter((m) => m.status === 'blocked').length
  const selectedName = p.magi.find((m) => m.id === p.selected)?.name
  // Agreement figure (user, 2026-11-12), over the Magi that voted: only when they agree (every score ≥ 50) but not fully.
  // With a dissent the verdict already says who objects, and at 100% there is nothing to qualify.
  const agr = agreementFigure(p.magi)
  const tone = TONE[p.operation]
  const level = p.log.some((m) => m.level === 'err') ? 'err' : p.log.some((m) => m.level === 'warn') ? 'warn' : 'ok'

  return (
    <section className="magi-frame" aria-label={t('magi.display.status')}>
      <div className="magi-screen">
        <svg className="magi-svg" viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} aria-label={`MAGI — ${head.gloss.join(' / ')}`}>

          {/* Continuous top double line, across the whole display */}
          <g className={`band ${tone}`}>
            <line x1={22} y1={14} x2={978} y2={14} />
            <line x1={22} y1={21} x2={978} y2={21} />
          </g>
          <HeaderBand tone={tone} x0={22} x1={340} kanji={head.left} gloss={head.gloss[0]} />
          <HeaderBand tone={tone} x0={660} x1={978} kanji={head.right} gloss={head.gloss[1]} />

          {/* Service messages, top-left */}
          {/* The text box ends 14px above CASPER's plate (y 250): newest line first, older lines fade out at the bottom. */}
          <defs>
            <linearGradient id="svc-fade" gradientUnits="userSpaceOnUse" x1={0} y1={214} x2={0} y2={236}>
              <stop offset="0" stopColor="#fff" />
              <stop offset="1" stopColor="#fff" stopOpacity={0} />
            </linearGradient>
            <mask id="svc-mask" maskUnits="userSpaceOnUse" x={0} y={0} width={340} height={236}>
              <rect x={0} y={0} width={340} height={236} fill="url(#svc-fade)" />
            </mask>
          </defs>
          <g className="svc" mask="url(#svc-mask)">
            <text x={42} y={174} className={`svc-head svc--${level}`}>SYS:{level.toUpperCase()}</text>
            {/* One left edge for the whole box: SYS head, then the agreement figure, then the log. */}
            {agr && (
              <text x={42} y={191} className="svc-agr">
                {agr}
              </text>
            )}
            {p.log.slice(-6).reverse().map((m, i) => (
              <text key={`${m.time}-${i}`} x={42} y={(agr ? 205 : 191) + i * 12.5} className={`svc-line svc--${m.level}`}>
                {m.time} {m.text.length > 38 ? `${m.text.slice(0, 37)}…` : m.text}
              </text>
            ))}
          </g>

          <Badge operation={p.operation} pass={pass} blocked={blocked} total={p.magi.length} />
          {p.partial && (p.operation === 'partial' || p.operation === 'rejected') && (
            <text x={958} y={224} textAnchor="end" className="badge-partial">
              <title>{p.partial}</title>
              {/* Who did not vote; the reasons (a quota message can be long) only in the title. */}
              {partialLabel(p.partial).length > 46 ? `${partialLabel(p.partial).slice(0, 45)}…` : partialLabel(p.partial)}
            </text>
          )}

          <g className="connector">
            <line x1={362} y1={254} x2={333} y2={283} />
            <line x1={638} y1={254} x2={667} y2={283} />
            <rect x={424} y={392} width={152} height={9} />
          </g>
          <text
            x={500}
            y={344}
            textAnchor="middle"
            className="magi-word wordmark"
            onClick={p.onMagiWord}
            role="button"
            aria-label={t('magi.display.deselect')}
          >
            MAGI
          </text>

          {p.magi.map((m) => {
            const shape = SHAPES[m.id]
            const [lx, ly] = LABEL_ANCHOR[m.id]
            const plate = PLATE[m.id]
            const pct = m.contextUsed === null ? t('magi.na') : `${Math.round(m.contextUsed * 100)}%`
            const clipId = `clip-${m.id}`
            const isSel = p.selected === m.id
            return (
              <g
                key={m.id}
                className={`magus magus--${m.status}${isSel ? ' is-selected' : ''}`}
                onClick={() => p.onMagus(m.id)}
                onDoubleClick={p.onMagusDetails ? () => p.onMagusDetails!(m.id) : undefined}
                role="button"
                aria-pressed={isSel}
                aria-label={t('magi.display.magusLabel', { name: m.name, status: statusText(m.status), pct })}
              >
                <defs>
                  <clipPath id={clipId}>
                    <polygon points={toPoints(shape)} />
                  </clipPath>
                </defs>
                <polygon className="magus-body" points={toPoints(shape)} />
                {m.contextUsed !== null && (
                  <g clipPath={`url(#${clipId})`}>
                    <DefragOverlay shape={shape} seed={SEED[m.id]} used={m.contextUsed} color={CELL_COLOR[m.status]} exclude={plate} />
                  </g>
                )}
                <rect className="magus-plate" x={plate.x} y={plate.y} width={plate.w} height={plate.h} />
                <text x={lx} y={ly} textAnchor="middle" className="magus-name">
                  {m.name} • {m.number}
                </text>
                <text x={lx} y={ly + 28} textAnchor="middle" className="magus-sub">
                  {m.agent.toUpperCase()} · {m.model.toUpperCase()}
                </text>
                <text x={lx} y={ly + 48} textAnchor="middle" className="magus-sub">
                  {statusText(m.status)} · {t('magi.display.ctx')} {pct}
                </text>
                {m.status === 'input' && (
                  <g className="magus-tag">
                    <rect x={plate.x + plate.w - 76} y={plate.y - 26} width={76} height={22} />
                    <text x={plate.x + plate.w - 38} y={plate.y - 10} textAnchor="middle">
                      {t('magi.status.inputTag')}
                    </text>
                  </g>
                )}
                {isSel && <polygon className="magus-outline" points={toPoints(shape)} />}
              </g>
            )
          })}
        </svg>

        {p.pinsFor && (
          <div
            className="pins"
            style={{
              left: `${(LABEL_ANCHOR[p.pinsFor][0] / VIEW_W) * 100}%`,
              top: `${(LABEL_ANCHOR[p.pinsFor][1] / VIEW_H) * 100}%`,
            }}
          >
            <button className="pin" onClick={() => p.onDetails(p.pinsFor!)}>
              <LensIcon />
              <small>{t('magi.display.details')}</small>
            </button>
          </div>
        )}
      </div>

      {/* A vendor failure (credit, key, rate limit, overload) named in plain words, near the display: not only a console line. */}
      {p.notices && p.notices.length > 0 && (
        <div className="magi-notice" role="alert">
          {p.notices.map((n) => (
            <p key={n}>{n}</p>
          ))}
        </div>
      )}

      {/* Mobile only: the service log leaves the SVG to stay legible */}
      <ol className="svc-list" aria-label={t('magi.display.serviceMessages')}>
        {agr && <li className="svc-agr">{agr}</li>}
        {p.log.slice(-4).map((m, i) => (
          <li key={`${m.time}-${i}`} className={`svc--${m.level}`}>
            <time>{m.time}</time> {m.text}
          </li>
        ))}
      </ol>

      {/* Where the Magi answer: unified stream with test output, in place of the old access-code row */}
      {p.console}

      <Composer selectedName={selectedName ?? null} selected={p.selected} onSubmit={p.onQuestion} running={p.running} canStop={p.canStop} onStop={p.onStop} onNew={p.onNew} auto={p.auto} onAuto={p.onAuto} />
    </section>
  )
}

function HeaderBand({ x0, x1, kanji, gloss, tone }: { x0: number; x1: number; kanji: string; gloss: string; tone: string }) {
  const cx = (x0 + x1) / 2
  return (
    <g className={`band ${tone}`}>
      <line x1={x0} y1={104} x2={x1} y2={104} />
      <line x1={x0} y1={111} x2={x1} y2={111} />
      {/* key → remount → flicker animation on every change */}
      <text key={kanji} x={cx} y={86} textAnchor="middle" className="band-kanji">
        {kanji}
      </text>
      <text key={gloss} x={cx} y={130} textAnchor="middle" className="band-gloss">
        {gloss}
      </text>
    </g>
  )
}

function Badge({ operation, pass, blocked, total }: { operation: Operation; pass: number; blocked: number; total: number }) {
  const voted = operation === 'approved' || operation === 'rejected' || operation === 'partial'
  // A failed vote (a Magus failed, nobody objected) shows 失敗, never a tally that reads as votes against.
  const failed = operation === 'failed' || operation === 'vote-failed'
  // PARTIAL: passed among fewer than three Magi, not the trio's decision (user decision 2026-12-04).
  const cls = failed ? 'badge--ko' : voted ? (blocked ? 'badge--ko' : operation === 'partial' ? 'badge--partial' : 'badge--ok') : operation === 'standby' ? 'badge--info' : 'badge--busy'
  return (
    <g className={`badge ${cls}`}>
      <rect x={826} y={148} width={132} height={60} />
      {voted ? (
        <text x={892} y={189} textAnchor="middle" className="badge-tally">
          {pass}/{total}
        </text>
      ) : (
        <text x={892} y={190} textAnchor="middle">
          {operation === 'vote-failed' ? '失敗' : failed ? '異常' : operation === 'standby' ? '情報' : '審議中'}
        </text>
      )}
    </g>
  )
}
