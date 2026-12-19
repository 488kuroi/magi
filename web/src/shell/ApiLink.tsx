import type { ReactNode } from 'react'
import { LINK_ATTRS } from '../magi/markdownParse'
import { apiObjectUrl, isApi } from './authApi'
import './apiLink.css'

/** A link: an /api file is fetched with the page token on click and saved from a blob: URL; any other link opens as usual. */
export function ApiLink({ href, children, name }: { href: string; children: ReactNode; name: string }) {
  if (!isApi(href))
    return (
      <a href={href} {...LINK_ATTRS}>
        {children}
      </a>
    )
  const open = async (e: { preventDefault: () => void }) => {
    e.preventDefault()
    const url = await apiObjectUrl(href)
    if (!url) return
    const a = document.createElement('a')
    a.href = url
    a.download = name
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
  // A button styled as a link, not <a href="#">: middle-click or "open in new tab" opened MAGI's own page (W-07).
  return (
    <button type="button" className="api-link" onClick={(e) => void open(e)}>
      {children}
    </button>
  )
}
