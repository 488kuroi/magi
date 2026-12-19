import { Fragment, useEffect, useState } from 'react'
import { ApiLink } from '../shell/ApiLink'
import { apiObjectUrl, isApi } from '../shell/authApi'
import { LINK_ATTRS, parseMd, type Inline } from './markdownParse'

/** An image: an /api one is fetched with the page token and shown from a blob: URL (spec 2026-12-04 §6b); a blob: preview as is. */
function MdImage({ href, alt }: { href: string; alt: string }) {
  const [url, setUrl] = useState<string | null>(isApi(href) ? null : href)
  useEffect(() => {
    if (!isApi(href)) return setUrl(href)
    // A new href: no stale (revoked) blob in the meantime.
    setUrl(null)
    let off = false
    let made: string | null = null
    void apiObjectUrl(href).then((u) => {
      if (off) return u && URL.revokeObjectURL(u)
      made = u
      setUrl(u)
    })
    return () => {
      off = true
      if (made) URL.revokeObjectURL(made)
    }
  }, [href])
  if (url === null) return <span className="md-img-link">{alt}</span>
  return (
    <a href={url} {...LINK_ATTRS} className="md-img-link">
      <img className="md-img" src={url} alt={alt} />
    </a>
  )
}

function Inl({ parts }: { parts: Inline[] }) {
  return (
    <>
      {parts.map((p, i) =>
        p.t === 'b' ? (
          <strong key={i}>{p.kids ? <Inl parts={p.kids} /> : p.v}</strong>
        ) : p.t === 'i' ? (
          <em key={i}>{p.kids ? <Inl parts={p.kids} /> : p.v}</em>
        ) : p.t === 'code' ? (
          <code key={i}>{p.v}</code>
        ) : p.t === 'img' ? (
          // Only MAGI's proxy and local blob previews reach here (markdownParse.imageHref).
          <MdImage key={i} href={p.href} alt={p.v} />
        ) : p.t === 'a' ? (
          // Only http(s) and MAGI's attachment proxy reach here (markdownParse.safeHref, bareUrl); a URL in code stays plain text.
          <ApiLink key={i} href={p.href} name={p.v}>
            {p.v}
          </ApiLink>
        ) : (
          <Fragment key={i}>{p.v}</Fragment>
        ),
      )}
    </>
  )
}

function Lines({ lines }: { lines: Inline[][] }) {
  return (
    <>
      {lines.map((l, i) => (
        <Fragment key={i}>
          {i > 0 && <br />}
          <Inl parts={l} />
        </Fragment>
      ))}
    </>
  )
}

/** Renders a Magus's or the Synthesizer's text: React escapes every string, so no HTML from the text reaches the page. */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      {parseMd(text).map((b, i) => {
        switch (b.t) {
          case 'p':
            return (
              <p key={i}>
                <Lines lines={b.lines} />
              </p>
            )
          case 'quote':
            return (
              <blockquote key={i}>
                <Lines lines={b.lines} />
              </blockquote>
            )
          case 'pre':
            return <pre key={i}>{b.v}</pre>
          case 'list': {
            const items = b.items.map((it, j) => (
              <li key={j}>
                <Inl parts={it} />
              </li>
            ))
            return b.ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>
          }
          case 'table':
            return (
              <div key={i} className="md-table">
                <table>
                  <thead>
                    <tr>
                      {b.head.map((c, j) => (
                        <th key={j}>
                          <Inl parts={c} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((r, j) => (
                      <tr key={j}>
                        {r.map((c, k) => (
                          <td key={k}>
                            <Inl parts={c} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
        }
      })}
    </div>
  )
}
