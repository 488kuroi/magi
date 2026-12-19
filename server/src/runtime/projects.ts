import type { Pool } from 'pg'
import { getConversation, getProject, type Project } from '../store/conversations.js'
import { type FolderLimits, type FolderState, reachableKind, storeOf, type ProjectKind } from './folderStore.js'
import type { Ownership } from './owner.js'
import { folderStateOf, prepareWorkspace, repoOf, sourceOf, type Workspace } from './workspace.js'

/**
 * Several Projects, one in use (spec 2026-12-18-several-projects). MAGI runs one Conversation at a time, so one Project at a time is
 * "in use": the Project of the Conversation opened last, or the one the user chose on the Projects page; it is the default of a new
 * Conversation and the list the Conversations page shows. It starts as MAGI_PROJECT_FOLDER's Project (main.ts) and is not saved:
 * after a restart MAGI is on the starting Project again.
 */
export interface ProjectsOptions {
  /**
   * Main sets it: a Project is usable only when its folder is inside the share (links followed, no credential folder) or is trusted.
   * Without it (tests) every known Project is usable.
   */
  strict?: boolean
  /** The shared folder (config.shareDir); without one, only trusted folders are usable when strict. */
  shareDir?: string | null
  /** Folders MAGI checked itself and reads wherever they are: the starting Project and the sample Project (config.ts). */
  trusted?: string[]
}

export class Projects {
  private current: string
  private readonly strict: boolean
  private readonly shareDir: string | null
  private readonly trusted: string[]

  constructor(
    private readonly pool: Pool,
    startId: string,
    opts: ProjectsOptions = {},
  ) {
    this.current = startId
    this.strict = opts.strict ?? false
    this.shareDir = opts.shareDir ?? null
    this.trusted = opts.trusted ?? []
  }

  /** The id of the Project in use. */
  get inUse(): string {
    return this.current
  }

  use(projectId: string): void {
    this.current = projectId
  }

  /**
   * The kind of a Project's folder, or null where MAGI does not look (reachableKind: inside the share only, never through a link out of
   * it or in a credential folder; a trusted folder is read wherever it is). Without `strict` the Project in use is read wherever it is
   * too (the page's behaviour before several Projects).
   */
  kindOf(p: Pick<Project, 'id' | 'folder'>): ProjectKind | null {
    return reachableKind(p.folder, this.shareDir, this.trusted.includes(p.folder) || (!this.strict && p.id === this.current))
  }

  /** Why MAGI may not run on Project `projectId` (unknown, or its folder is not reachable), or null. */
  async usable(projectId: string): Promise<string | null> {
    const p = await getProject(this.pool, projectId)
    if (!p) return 'a Project MAGI no longer knows'
    if (!this.strict || this.trusted.includes(p.folder)) return null
    if (this.kindOf(p) === null) return `Project ${p.name}'s folder (${p.folder}) is not reachable: it must be a folder inside the shared folder`
    return null
  }
}

/** A Conversation's Project as the runtime needs it: its id, its folder, and MAGI's store for it (a folder without git). */
export interface ConvProject {
  id: string
  folder: string
  store: string
}

export interface ProjectPathsDeps {
  pool: Pool
  dataDir: string
  projects: Projects
  own: Ownership
  limits: FolderLimits
}

/**
 * Every place that used to assume the one start-up Project asks here instead: the Project, the store, the repository MAGI reads and the
 * plain folder come from the Conversation's own row (conversations.project_id). A Project whose folder is not usable is refused.
 */
export function projectPaths(d: ProjectPathsDeps) {
  const of = async (convId: string): Promise<ConvProject> => {
    const conv = await getConversation(d.pool, convId)
    if (!conv) throw new Error('unknown conversation')
    const p = await getProject(d.pool, conv.projectId)
    const why = await d.projects.usable(conv.projectId)
    if (!p || why) throw new Error(why ?? 'a Project MAGI no longer knows')
    return { id: p.id, folder: p.folder, store: storeOf(d.dataDir, p.id) }
  }
  return {
    of,
    /** The Conversation's workspace, cloned from its own Project (runtime/workspace.ts prepareWorkspace). */
    prepare: async (convId: string): Promise<Workspace> => {
      const p = await of(convId)
      return prepareWorkspace(p.folder, d.dataDir, convId, d.own, { store: p.store, limits: d.limits })
    },
    /** The repository holding the Conversation's base and merged version: its Project (git) or MAGI's store for it (plain folder). */
    repoFor: async (convId: string): Promise<string> => {
      const p = await of(convId)
      return repoOf(d.dataDir, convId, p.folder, p.store)
    },
    /** The user's plain folder of a plain-folder Conversation (Apply writes there), else undefined. */
    plainFolderOf: async (convId: string): Promise<string | undefined> => (sourceOf(d.dataDir, convId) === 'folder' ? (await of(convId)).folder : undefined),
    /** S-07 P18: a plain-folder Conversation's merged changes read from its Project's store, never through an opened Conversation. */
    folderState: async (convId: string): Promise<FolderState | null> => folderStateOf(d.dataDir, convId, (await of(convId)).store),
  }
}
