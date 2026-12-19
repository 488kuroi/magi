import { useSyncExternalStore } from 'react'

export type Route =
  | { name: 'home' }
  | { name: 'agents' }
  | { name: 'magi' }
  | { name: 'connectors' }
  | { name: 'mcps' }
  /** Settings > Operations (ticket 18): the operations history. */
  | { name: 'operations' }
  | { name: 'profile' }
  | { name: 'info' }
  /** Conversation history (ticket 15). */
  | { name: 'conversations' }
  /** PROTOTYPE (ticket 16): Projects page (variant A). */
  | { name: 'projects' }
  /** Tickets page (slice 3): an open Ticket is #/tickets/<source>/<key>, the create form #/tickets/new. */
  /** The open Conversation's services (spec 2026-12-04-reachable-services), from the sidebar. */
  | { name: 'services' }
  /** The open Conversation's files panel, over the home, from the sidebar. */
  | { name: 'files' }
  | { name: 'tickets'; open?: { source: 'linear' | 'jira'; key: string }; create?: boolean }

export function parse(hash: string): Route {
  const [, a, b, c] = hash.replace(/^#/, '').split('/')
  if (a === 'settings' && (b === 'agents' || b === 'magi' || b === 'connectors' || b === 'mcps' || b === 'operations')) return { name: b }
  if (a === 'profile') return { name: 'profile' }
  if (a === 'info') return { name: 'info' }
  if (a === 'conversations') return { name: 'conversations' }
  if (a === 'projects') return { name: 'projects' }
  if (a === 'services') return { name: 'services' }
  if (a === 'files') return { name: 'files' }
  if (a === 'tickets') {
    if (b === 'new') return { name: 'tickets', create: true }
    if ((b === 'linear' || b === 'jira') && c) {
      // A hand-typed or truncated address can hold a broken %-escape; it opens the list.
      try {
        return { name: 'tickets', open: { source: b, key: decodeURIComponent(c) } }
      } catch {
        return { name: 'tickets' }
      }
    }
    return { name: 'tickets' }
  }
  return { name: 'home' }
}

export function href(r: Route): string {
  switch (r.name) {
    case 'home':
      return '#/'
    case 'agents':
    case 'magi':
    case 'connectors':
    case 'mcps':
    case 'operations':
      return `#/settings/${r.name}`
    case 'tickets':
      return r.create ? '#/tickets/new' : r.open ? `#/tickets/${r.open.source}/${encodeURIComponent(r.open.key)}` : '#/tickets'
    default:
      return `#/${r.name}`
  }
}

export const go = (r: Route) => {
  location.hash = href(r)
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(
    (cb) => {
      window.addEventListener('hashchange', cb)
      return () => window.removeEventListener('hashchange', cb)
    },
    () => location.hash,
  )
  return parse(hash)
}
