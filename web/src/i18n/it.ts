import { common } from './it/common.ts'
import { shell } from './it/shell.ts'
import { settings } from './it/settings.ts'
import { magi } from './it/magi.ts'
import { tickets } from './it/tickets.ts'
import { conversations } from './it/conversations.ts'
import { projects } from './it/projects.ts'
import { operations } from './it/operations.ts'
import type { Dict } from './en.ts'

export const it: Dict = {
  ...common,
  ...shell,
  ...settings,
  ...magi,
  ...tickets,
  ...conversations,
  ...projects,
  ...operations,
}
