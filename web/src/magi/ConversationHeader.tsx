// One Magus's private delete (deletes.ts, decision 12) in its details sheet, and on desktop below the MAGI main box. The whole
// Conversation is archived or deleted only from the Conversations page.
import { Ask } from './Ask'
import { deletesFor } from './deletes'
import type { MagusId } from './types'
import './files.css'

export function DeleteButtons({ view, onPrivate }: { view: MagusId; onPrivate: (m: MagusId) => Promise<string | null> }) {
  return (
    <>
      {deletesFor(view).map((d) => (
        <Ask key={`${d.kind}-${d.magus}`} label={d.label} question={d.question} yes={d.yes} onYes={() => onPrivate(d.magus)} />
      ))}
    </>
  )
}
