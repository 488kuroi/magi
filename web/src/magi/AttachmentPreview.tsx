import { t } from '../i18n/index.ts'
import { extOf, fmtSize, type Attachment } from './attachments'

/** Thumbnail used both in the composer tray (with remove) and in the chat (full = larger, playable). */
export function AttachmentPreview({ a, onRemove, full }: { a: Attachment; onRemove?: () => void; full?: boolean }) {
  const media = (() => {
    switch (a.kind) {
      case 'image':
        return <img src={a.url} alt={a.name} />
      case 'video':
        return <video src={a.url} muted={!full} controls={full} preload="metadata" />
      case 'audio':
        return full ? <audio src={a.url} controls preload="metadata" /> : <span className="att-ext">♪ {extOf(a.name)}</span>
      case 'pdf':
        return full ? <iframe src={a.url} title={a.name} /> : <span className="att-ext">PDF</span>
      case 'text':
        return <pre className="att-text">{a.excerpt}</pre>
      default:
        return <span className="att-ext">{extOf(a.name)}</span>
    }
  })()
  return (
    <figure className={`att att--${a.kind}${full ? ' att--full' : ''}`}>
      {/* Playable media keep their own controls; a link around them would hijack the clicks */}
      {full && (a.kind === 'video' || a.kind === 'audio' || a.kind === 'pdf') ? (
        <div className="att-media">{media}</div>
      ) : (
        <a className="att-media" href={a.url} target="_blank" rel="noreferrer" title={t('magi.att.open', { name: a.name })}>
          {media}
        </a>
      )}
      <figcaption>
        <span className="att-name">{a.name}</span>
        <span className="att-size">{fmtSize(a.size)}</span>
      </figcaption>
      {onRemove && (
        <button type="button" className="att-remove" onClick={onRemove} aria-label={t('magi.att.remove', { name: a.name })}>
          ×
        </button>
      )}
    </figure>
  )
}
