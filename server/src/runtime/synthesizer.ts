import { mkdirSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import type { Agent, AgentKind } from '../agents/types.js'
import type { Ownership } from './owner.js'
import { removeTree } from './workspace.js'

/**
 * The Synthesizer (spec 2026-12-09-synthesizer-any-agent): an ACP agent session, like a Magus, with the agent and model chosen on
 * Settings > Magi (default: Melchior's). One session per merge: it starts, answers and closes, so nothing carries over between turns.
 * It may do nothing but answer: no MCP, no Project copy, an empty working folder of its own, every permission request refused without a
 * card, run as its own Linux user (`synth`) with only its own agent's key in its environment (agents/start.ts startSynth).
 */
export interface SynthResult {
  text: string
  /** The model the agent reports it ran, else the one chosen. */
  model: string
  /** The cost the agent reported; null when it reports none (Codex): MAGI says "Synthesizer cost not available". */
  costUsd: number | null
}

export interface Synthesizer {
  (question: string, answersXml: string): Promise<SynthResult>
  /** The pre-turn check: null when the chosen agent can answer now; else its name and why not (not installed, no key). */
  check?: () => Promise<{ agent: string; why: string } | null>
}

/** A Synthesizer failure, naming the agent it ran on (the FAILED · synthesizer notice names it). */
export class SynthError extends Error {
  constructor(
    readonly agent: string,
    message: string,
  ) {
    super(message)
  }
}

/** From the live prototype (ticket 08 addendum, 2026-11-12); scoped to the current turn after the live run of 2026-11-12. */
export const SYNTH_SYSTEM = [
  "You are the Synthesizer of MAGI. Three Magi each worked alone on the operator's question, each in its own copy of the repository.",
  'Write ONE reply to the operator that merges their final answers.',
  'Use only what the answers say: add no facts and make no decisions.',
  'Give the operator the content itself (the list, the table, the figures, the text), taken from the answers; never just describe what a Magus produced.',
  'When only some Magi could answer, give the content from those that could, and say in one short line which Magi could not and why.',
  'Never hide disagreement: when they differ on facts, results or recommendations, say plainly who says what, by name.',
  'If a Magus failed or was interrupted, say so.',
  "The operator answers each Magus's tool requests separately, and may approve a step for one Magus and deny it for another. The <operator_decisions> list, when present, says what the operator approved or denied to each Magus in this turn. A Magus that was denied a step did not run it: that is not a disagreement about facts. Say plainly who ran it, with what result, and who was denied.",
  'When there is no <operator_decisions> list, say nothing about approvals, denials or tool steps.',
  'When a <merge_result> is present, say in one line where the merged version of the code is and how many improvements were applied or rejected, or that there is no merged version and why.',
  // Quick fix Q3 (user, 2026-12-04): the counter-app reply gave three folders, three ways to run it and three container URLs.
  'When the <merge_result> lists <merged_files>, the result is that ONE merged version, and it comes before the rules above on the content: describe it: the branch, its folder and files (from <merged_files> and <improvements>), and give ONE way to run it, with the commands the operator runs on their own computer from that branch; never each Magus\'s own folder, steps or way to run it, and never an address or port from inside the Magi\'s containers (localhost, 127.0.0.1): the operator cannot open them (the addresses in <services> are the only exception).',
  'Without <merged_files>, write the reply from the answers as above.',
  // R1 (user, 2026-12-04): a turn that merged nothing got a reply saying it had no details about the branch.
  "The <branch_state> block, when present, is the Conversation's merged result as it stands on its branch now, whether or not this turn merged anything: describe the merged result as it stands on the branch (its name and its top-level folders and files), not from the Magi's claims; when the Magi disagree about what is on the branch, <branch_state> is right. If the branch holds several competing versions of the same thing (for example two folders with the same app), say so plainly and name them. Never say you have no details about the branch when <branch_state> is present. When <branch_state> says a Magus's version goes to the branch only if the reply vote passes (with its <pending_files>), describe that Magus's work as pending the vote, never as absent.",
  // Review m8 (S-07 ruling 15): in a Project folder without git MAGI keeps the merged version itself; the user takes it with Apply.
  "When <branch_state> says MAGI keeps the merged version (of this folder, or itself: a Project folder without git), there is no branch for the operator, and this comes before every rule above that names a branch: call it the merged version, never a branch, say whether it is applied to the folder as <branch_state> says, and that the operator writes it into their folder with the Apply to folder button; give no git command, and give any way to run it from the operator's folder once applied.",
  // Task 5 of the reachable services (spec 2026-12-04-reachable-services §5): MAGI runs the merged services on ports the operator can open.
  // Update 2026-12-11 (no dead links): an address reaches the operator only for a service that is running.
  "The <services> block, when present, lists the merged services MAGI runs for this Conversation, each with its name and its state at this moment; only a running service has an address in <services>, and the addresses in <services> are the only exception to the rule on container addresses: they are real addresses the operator opens on their own computer. Give each service by name. For a running service, write each http:// address as a Markdown link, and any other address as plain text. For a service in any other state (starting, not-listening, failed, stopped, pending-vote), give no address and no link: say its state and the reason <services> gives, in plain words, and that the Services card in MAGI shows the link once it runs. Never take a service address or port from the Magi's answers: a Magus may give one that is not live.",
  'Mention disagreement only when the answers really differ; when they agree, do not say there is no disagreement.',
  'Refer to each Magus by its name in capitals (MELCHIOR, BALTHASAR, CASPER), never as he or she.',
  'You cannot act: never offer to do anything (run tests, show a diff, make changes) and never propose next steps on your own behalf.',
  "Reply in the language of the operator's question. Be brief around the content: no preamble, no summary of who said what beyond the rules above. Markdown is allowed (tables, lists, bold); keep a table as a table. No headings.",
].join(' ')

/** What one Synthesizer session starts with (agents/start.ts startSynth). No MCP, no resume, no upload folders. */
export interface SynthSession {
  cwd: string
  configDir: string
  instructions: string
  model: string
  apiKey: string
}

/** The run folder of one merge: an empty working folder and the agent's own config folder; remove() takes both. */
export interface SynthFolder {
  cwd: string
  configDir: string
  remove(): void
}

export interface AgentSynthDeps {
  /** The agent and model in use: Settings > Magi > SYNTHESIZER, else Melchior's (store/magiConfig.ts synthOf). Read at each merge. */
  settings: () => Promise<{ agent: AgentKind; model: string }>
  /** Which agents can run now (config.ts agentsAvailable: installed, and a key). */
  available: () => Record<AgentKind, { available: boolean; why?: string }>
  /** The key per agent (config.ts readKeys: the page's, else the file's), read at each merge. */
  keys: () => Record<AgentKind, string | null>
  /** The agent's name as the page shows it (Claude Code, Codex, …). */
  nameOf: (kind: AgentKind) => string
  start: (kind: AgentKind) => (s: SynthSession) => Agent
  folder: () => SynthFolder
  /** How long one merge may take before it fails; default 10 minutes. */
  timeoutMs?: number
}

const DENY = 'The Synthesizer only answers: it runs no tool.'

/** The Synthesizer on any installed agent. Runs one at a time: a merge waits for the previous one's session (and its reap) to end. */
export function agentSynthesizer(d: AgentSynthDeps): Synthesizer {
  const timeoutMs = d.timeoutMs ?? 600_000
  let last: Promise<unknown> = Promise.resolve()

  async function check(): Promise<{ agent: string; why: string } | null> {
    const s = await d.settings()
    const can = d.available()[s.agent]
    if (can?.available) return null
    return { agent: d.nameOf(s.agent), why: can?.why ?? 'unavailable' }
  }

  async function once(question: string, answersXml: string): Promise<SynthResult> {
    const s = await d.settings()
    const name = d.nameOf(s.agent)
    const can = d.available()[s.agent]
    if (!can?.available) throw new SynthError(name, can?.why ?? 'unavailable')
    const apiKey = d.keys()[s.agent]
    if (!apiKey) throw new SynthError(name, 'no key')
    const f = d.folder()
    let agent: Agent
    try {
      agent = d.start(s.agent)({ cwd: f.cwd, configDir: f.configDir, instructions: SYNTH_SYSTEM, model: s.model, apiKey })
    } catch (err) {
      f.remove()
      throw new SynthError(name, err instanceof Error ? err.message : String(err))
    }
    return new Promise<SynthResult>((resolve, reject) => {
      let model = s.model
      let done = false
      const finish = (r: SynthResult | Error) => {
        if (done) return
        done = true
        clearTimeout(timer)
        void agent
          .stop()
          .catch(() => {})
          .finally(() => {
            try {
              f.remove()
            } catch {
              // left in place: the synth user's own folder, which nobody else can open
            }
            if (r instanceof Error) reject(r)
            else resolve(r)
          })
      }
      const timer = setTimeout(() => finish(new SynthError(name, `no answer after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs)
      agent.on((ev) => {
        switch (ev.kind) {
          case 'model':
            if (ev.model) model = ev.model
            return
          case 'approval':
            // Not a Magus: it has nothing to ask for, so no card is shown.
            agent.answer(ev.requestId, { behavior: 'deny', message: DENY })
            return
          case 'result':
            if (!ev.ok) return finish(new SynthError(name, `Turn ended: ${ev.subtype}${ev.text ? ` · ${ev.text}` : ''}`))
            return finish({ text: ev.text.trim(), model, costUsd: ev.sessionCostUsd !== undefined ? ev.costUsd : null })
          case 'exit':
            return finish(new SynthError(name, `Process exited (code ${ev.code ?? '—'}${ev.signal ? `, ${ev.signal}` : ''}).`))
        }
      })
      agent.send([{ type: 'text', text: `<question>\n${question}\n</question>\n${answersXml}` }])
    })
  }

  const synth = ((question: string, answersXml: string) => {
    const run = last.then(() => once(question, answersXml))
    last = run.catch(() => {})
    return run
  }) as Synthesizer
  synth.check = check
  return synth
}

/**
 * The run folders, under `<dataDir>/synth` (in the container magi:g-synth 3770, docker/entrypoint.sh): one per merge, made by MAGI and
 * handed to the synth user's group (own.synthDir), with an empty working folder and the agent's own config folder. No Project copy.
 */
export function synthFolders(dataDir: string, own: Pick<Ownership, 'synthDir'>): () => SynthFolder {
  return () => {
    const base = join(dataDir, 'synth')
    mkdirSync(base, { recursive: true })
    const dir = mkdtempSync(join(base, 'run-'))
    const cwd = join(dir, 'work')
    const configDir = join(dir, 'config')
    mkdirSync(cwd)
    mkdirSync(configDir)
    own.synthDir(dir)
    return { cwd, configDir, remove: () => void removeTree(dir) }
  }
}
