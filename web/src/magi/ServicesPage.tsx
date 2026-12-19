// The open Conversation's services (spec 2026-12-04-reachable-services §6), from the sidebar's Services entry (#/services): the
// services card with its actions, or an empty state when the Conversation has none.
import type { ComponentProps } from 'react'
import { t } from '../i18n/index.ts'
import { ServicesCard } from './ServicesCard'
import './files.css'
import './services.css'

export function ServicesPage(props: ComponentProps<typeof ServicesCard>) {
  return (
    <main className="svc-page">
      <header className="svc-page-head">
        <h1>{t('magi.services.title')}</h1>
      </header>
      {props.services.length === 0 ? <p className="fp-empty">{t('magi.services.none')}</p> : <ServicesCard {...props} />}
    </main>
  )
}
