import type { JiraSecret } from '../connectors/jira.js'
import { jiraTracker } from './jira.js'
import { linearTracker } from './linear.js'
import type { Source, Tracker } from './types.js'

/** The tracker for a stored Connector secret. */
export function trackerFor(kind: Source, secret: unknown): Tracker {
  return kind === 'linear' ? linearTracker(secret as { key: string }) : jiraTracker(secret as JiraSecret)
}
