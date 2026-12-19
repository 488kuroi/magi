import { common } from './de/common.ts'
import { shell } from './de/shell.ts'
import { settings } from './de/settings.ts'
import { magi } from './de/magi.ts'
import { tickets } from './de/tickets.ts'
import { conversations } from './de/conversations.ts'
import { projects } from './de/projects.ts'
import { operations } from './de/operations.ts'
import type { Dict } from './en.ts'

export const de: Dict = {
  ...common,
  ...shell,
  ...settings,
  ...magi,
  ...tickets,
  ...conversations,
  ...projects,
  ...operations,
}
