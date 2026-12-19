// A translated text with elements inside it: `tx('shell.login.tokenNote', { file: <code>setup-token</code> })` puts each element where
// the text has its `{file}`. Plain `{name}` values still go through t(); use this only when a placeholder must be a React element.
import { Fragment, type ReactNode } from 'react'
import { t, type Key } from './index.ts'

export function tx(key: Key, nodes: Record<string, ReactNode>): ReactNode {
  return t(key)
    .split(/(\{\w+\})/)
    .map((part, i) => {
      const name = /^\{(\w+)\}$/.exec(part)?.[1]
      return <Fragment key={i}>{name !== undefined && Object.hasOwn(nodes, name) ? nodes[name] : part}</Fragment>
    })
}
