import { useEffect, useState, type ReactNode } from 'react'
import { t } from '../i18n/index.ts'
import { getSession, shownName } from '../settings/profileApi'
import { href, type Route } from '../route'
import { useIsMobile } from '../useIsMobile'
import { AgentsIcon, BubbleIcon, BurgerIcon, ChevronIcon, ClockIcon, CloseIcon, InfoIcon, LinkIcon, MagiIcon, PlugIcon, UserIcon } from './Icons'
import './shell.css'

export interface Item {
  route: Route
  label: string
  icon: ReactNode
  /** Label is the product name: render it in the MAGI wordmark face. */
  wordmark?: boolean
  /** A pulsing dot beside the label (on the icon when collapsed), with this accessible label; none when absent. */
  dot?: string | null
}

// Built at render (not at load) so the labels follow the language.
const mainItems = (): Item[] => [
  { route: { name: 'home' }, label: 'MAGI', icon: <MagiIcon />, wordmark: true },
  { route: { name: 'conversations' }, label: t('shell.nav.conversations'), icon: <BubbleIcon /> },
]
const settingsItems = (): Item[] => [
  { route: { name: 'agents' }, label: t('shell.nav.agents'), icon: <PlugIcon /> },
  { route: { name: 'magi' }, label: t('shell.nav.magi'), icon: <AgentsIcon /> },
  { route: { name: 'connectors' }, label: t('shell.nav.connectors'), icon: <LinkIcon /> },
  { route: { name: 'mcps' }, label: t('shell.nav.mcps'), icon: <PlugIcon /> },
  { route: { name: 'operations' }, label: t('shell.nav.operations'), icon: <ClockIcon /> },
]
const accountItems = (): Item[] => [
  { route: { name: 'profile' }, label: t('shell.nav.profile'), icon: <UserIcon /> },
  { route: { name: 'info' }, label: t('shell.nav.info'), icon: <InfoIcon /> },
]

/** Spec 2026-12-18-profile-and-info: Profile sends this after a saved display name, so the sidebar shows it at once. */
export const NAME_EVENT = 'magi:display-name'
/** The logo (the user's file, web/public/brand). */
export const LOGO = '/brand/magi-logo-480.png'

const KEY = 'magi.sidebar.collapsed'
const readCollapsed = () => {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

/** extraMain: PROTOTYPE (ticket 16) nav items added by the active variant. */
export function AppShell({ route, children, extraMain = [] }: { route: Route; children: ReactNode; extraMain?: Item[] }) {
  const isMobile = useIsMobile()
  const [collapsed, setCollapsed] = useState(readCollapsed)
  const [drawerOpen, setDrawerOpen] = useState(false)
  // The display name at the sidebar's foot (null until read; "magi" when none is set).
  const [name, setName] = useState<string | null>(null)
  useEffect(() => {
    let off = false
    void getSession().then((r) => !off && 'session' in r && setName(shownName(r.session.displayName)))
    const onName = (e: Event) => setName(shownName(String((e as CustomEvent<string>).detail ?? '')))
    window.addEventListener(NAME_EVENT, onName)
    return () => {
      off = true
      window.removeEventListener(NAME_EVENT, onName)
    }
  }, [])

  const toggle = () =>
    setCollapsed((c) => {
      try {
        localStorage.setItem(KEY, c ? '0' : '1')
      } catch {
        /* storage unavailable: keep in memory only */
      }
      return !c
    })

  const active = (r: Route) => r.name === route.name
  const showLabels = isMobile || !collapsed

  const nav = (
    <nav className="nav" aria-label={t('shell.nav.main')}>
      <Group items={[...mainItems(), ...extraMain]} active={active} showLabels={showLabels} onPick={() => setDrawerOpen(false)} />
      <Group title={t('shell.nav.settings')} items={settingsItems()} active={active} showLabels={showLabels} onPick={() => setDrawerOpen(false)} />
      <Group title={t('shell.nav.account')} items={accountItems()} active={active} showLabels={showLabels} onPick={() => setDrawerOpen(false)} />
      {showLabels && name !== null && (
        <div className="sidebar-user" title={t('shell.user.title')}>
          {t('shell.user.signedInAs')} <span>{name}</span>
        </div>
      )}
    </nav>
  )

  if (isMobile) {
    return (
      <div className="shell shell--mobile">
        <header className="topbar">
          <button className="icon-btn" onClick={() => setDrawerOpen(true)} aria-label={t('shell.nav.openMenu')} aria-expanded={drawerOpen}>
            <BurgerIcon />
          </button>
          <span className="topbar-title wordmark">MAGI</span>
        </header>
        {drawerOpen && (
          <div className="drawer-backdrop" onClick={() => setDrawerOpen(false)}>
            <aside className="drawer" onClick={(e) => e.stopPropagation()}>
              <div className="drawer-head">
                <span className="brand wordmark">MAGI</span>
                <button className="icon-btn" onClick={() => setDrawerOpen(false)} aria-label={t('shell.nav.closeMenu')}>
                  <CloseIcon />
                </button>
              </div>
              {nav}
            </aside>
          </div>
        )}
        <div className="content">{children}</div>
      </div>
    )
  }

  return (
    <div className={`shell${collapsed ? ' is-collapsed' : ''}`}>
      <aside className="sidebar">
        <div className="sidebar-head">
          {!collapsed && (
            <span className="brand-row">
              <img className="brand-logo" src={LOGO} alt="" />
              <span className="brand wordmark">MAGI</span>
            </span>
          )}
          <button className="icon-btn" onClick={toggle} aria-label={collapsed ? t('shell.nav.expandMenu') : t('shell.nav.collapseMenu')} aria-expanded={!collapsed}>
            <ChevronIcon left={!collapsed} />
          </button>
        </div>
        {nav}
      </aside>
      <div className="content">{children}</div>
    </div>
  )
}

function Group(props: { title?: string; items: Item[]; active: (r: Route) => boolean; showLabels: boolean; onPick: () => void }) {
  return (
    <div className="nav-group">
      {props.title && props.showLabels && <div className="nav-title">{props.title}</div>}
      {props.title && !props.showLabels && <div className="nav-sep" />}
      {props.items.map((it) => (
        <a
          key={href(it.route)}
          href={href(it.route)}
          className={`nav-item${props.active(it.route) ? ' is-active' : ''}`}
          aria-current={props.active(it.route) ? 'page' : undefined}
          title={props.showLabels ? undefined : it.label}
          onClick={props.onPick}
        >
          {it.icon}
          {props.showLabels && <span className={it.wordmark ? 'wordmark' : undefined}>{it.label}</span>}
          {it.dot && <span className="nav-dot" role="img" aria-label={it.dot} title={it.dot} />}
        </a>
      ))}
    </div>
  )
}
