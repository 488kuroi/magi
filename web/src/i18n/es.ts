import { common } from './es/common.ts'
import { shell } from './es/shell.ts'
import { settings } from './es/settings.ts'
import { magi } from './es/magi.ts'
import { tickets } from './es/tickets.ts'
import { conversations } from './es/conversations.ts'
import { projects } from './es/projects.ts'
import { operations } from './es/operations.ts'
import type { Dict } from './en.ts'

export const es: Dict = {
  ...common,
  ...shell,
  ...settings,
  ...magi,
  ...tickets,
  ...conversations,
  ...projects,
  ...operations,
}
