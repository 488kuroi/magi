import { common } from './en/common.ts'
import { shell } from './en/shell.ts'
import { settings } from './en/settings.ts'
import { magi } from './en/magi.ts'
import { tickets } from './en/tickets.ts'
import { conversations } from './en/conversations.ts'
import { projects } from './en/projects.ts'
import { operations } from './en/operations.ts'

export const en = {
  ...common,
  ...shell,
  ...settings,
  ...magi,
  ...tickets,
  ...conversations,
  ...projects,
  ...operations,
} as const
/** Every key the UI can ask for. */
export type Dict = Record<keyof typeof en, string>
