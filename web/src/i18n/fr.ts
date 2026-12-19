import { common } from './fr/common.ts'
import { shell } from './fr/shell.ts'
import { settings } from './fr/settings.ts'
import { magi } from './fr/magi.ts'
import { tickets } from './fr/tickets.ts'
import { conversations } from './fr/conversations.ts'
import { projects } from './fr/projects.ts'
import { operations } from './fr/operations.ts'
import type { Dict } from './en.ts'

export const fr: Dict = {
  ...common,
  ...shell,
  ...settings,
  ...magi,
  ...tickets,
  ...conversations,
  ...projects,
  ...operations,
}
