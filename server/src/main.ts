import { randomBytes } from 'node:crypto'
import { closeSync, openSync, rmSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAGI_ENTRIES } from './agents/catalog.js'
import { directLauncher, gated, sudoLauncher } from './agents/launch.js'
import { realInstallIo } from './agents/realIo.js'
import { lockedKeys } from './agents/files.js'
import { liveAgents, startFor, startSynth } from './agents/start.js'
import type { AgentKind } from './agents/types.js'
import { agentsAvailable, loadConfig, mcpUrl as mcpUrlOf, readKeys, takeInitialPassword } from './config.js'
import { clientFor, ToolRunner } from './connectors/tools.js'
import { migrate } from './db/migrate.js'
import { connect } from './db/pool.js'
import { buildApp, buildMcpApp } from './http.js'
import { configFromStore, Hub } from './hub.js'
import { McpTokens } from './mcp.js'
import { McpPool } from './mcps/client.js'
import { ExtTools, onMcpsChanged } from './mcps/ext.js'
import { loadMasterKey } from './secrets.js'
import { shutdown } from './shutdown.js'
import { agentSynthesizer, synthFolders } from './runtime/synthesizer.js'
import { gitVersions } from './runtime/versions.js'
import { linuxOwnership, noOwnership } from './runtime/owner.js'
import { IDS } from './runtime/roles.js'
import { magusClearer, magusTranscriptRemover, mirrorOf, removeWorkspace } from './runtime/workspace.js'
import { Projects, projectPaths } from './runtime/projects.js'
import { Uploads } from './runtime/uploads.js'
import { ownAddress, ServiceRunner } from './runtime/services.js'
import { AgentStore, type InstalledAgent } from './store/agents.js'
import { AgentKeyStore } from './store/agentKeys.js'
import { ConnectorStore } from './store/connectors.js'
import { ensureStartProject, projectName } from './store/conversations.js'
import { EventStore } from './store/events.js'
import { MagiConfigStore, synthOf } from './store/magiConfig.js'
import { dropReservations, saveServiceLog } from './store/services.js'
import { OperationLog } from './store/operations.js'
import { applyInitialPassword } from './auth.js'
import { McpStore, secretValues } from './store/mcps.js'
import { trackerFor } from './tickets/trackers.js'

async function main() {
  // Spec 2026-12-19-initial-password: taken out of the environment first, so nothing started later (git, services, the Magi) inherits it.
  const initialPassword = takeInitialPassword()
  const config = loadConfig()
  const pool = await connect(config.databaseUrl)
  await migrate(pool)
  const store = new EventStore(pool)
  // Spec 2026-12-18-several-projects: MAGI_PROJECT_FOLDER is the starting Project, added to the list when it is not there yet (an existing
  // row keeps the name the user gave it). More Projects are added on the Projects page.
  const project = await ensureStartProject(pool, config.projectDir, projectName(config.projectDir))
  // Connectors: secrets sealed with <dataDir>/master.key; the Magi reach them only through MAGI's /mcp (spec 2026-11-13).
  const connectorStore = new ConnectorStore(pool, loadMasterKey(config.dataDir))
  const tokens = new McpTokens()
  // Delete calls wait for the user's answer on a MAGI card in the open Conversation (hub is created just below).
  // A read or write call the Magus declared dangerous (magi_declare) asks the same way.
  // The operations history (ticket 18): one log for the Hub (services), the Magi's tracker writes (runner) and the routes (everything else).
  const ops = new OperationLog(pool)
  const runner = new ToolRunner(
    connectorStore,
    clientFor,
    (ctx, tool, args) => hub.confirm(ctx, tool.name, args),
    (ctx, tool, args) => hub.dangerDeclared(ctx, tool.name, args),
    ops,
    // Spec 2026-12-08-requirements-watcher: a Magus's Connector write waits while a Ticket notice of its Conversation waits.
    (ctx) => hub.heldRefusal(ctx.conversationId),
  )
  const grantsOf = async () => Object.fromEntries((await connectorStore.list()).map((v) => [v.kind, v.grants]))
  // D-08: /mcp has its own port on 127.0.0.1 (MAGI_MCP_PORT), never the web port the container's firewall keeps the Magi off.
  const mcpUrl = mcpUrlOf(config)
  // Settings > Magi: read live at every start of a Magus's turn (spec goal 3).
  const magiConfig = new MagiConfigStore(pool)
  // Settings > MCPs: external MCP servers, served to each Magus through /mcp as <name>__<tool>.
  const mcpStore = new McpStore(pool, loadMasterKey(config.dataDir))
  const mcpPool = new McpPool()
  // A Codex Magus gets no external MCP tools until Codex MCP approvals are seen live (ruling I2); its kind is its saved agent.
  const ext = new ExtTools(mcpStore, mcpPool, async (m) => (await magiConfig.get()).magi[m].agent)
  // Ruling R1: the MCP secret values, redacted from stored events with the keys; read again whenever an MCP is saved or deleted.
  let mcpSecrets: string[] = []
  const readSecrets = async () => void (mcpSecrets = secretValues(await mcpStore.list()))
  await readSecrets()
  // The installed agents (Agents page): read again before every Magus start and every read of the config, so an install needs no restart.
  const agentStore = new AgentStore(pool)
  let installed: InstalledAgent[] = await agentStore.list()
  const refreshInstalled = async () => {
    installed = await agentStore.list()
  }
  // Agent keys set from Settings > Agents (spec 2026-12-09-agent-keys-in-page), sealed with the master key; they win over the key files.
  const agentKeys = new AgentKeyStore(pool, loadMasterKey(config.dataDir))
  await agentKeys.load()
  // Keys and availability are read each time they are asked (every Magus start, every PUT of the config): a key saved on the page or
  // added to a file later needs no restart, and applies at the next start of each Magus.
  const keys = () => readKeys(config.keysDir, installed, (id) => agentKeys.value(id))
  const agents = () => agentsAvailable(installed, keys(), config.keysDir, config.dataDir)
  // Every agent process starts as its Magus's Linux user through sudo in the container (compose sets MAGI_LAUNCHER=sudo); direct elsewhere.
  const bySudo = process.env.MAGI_LAUNCHER === 'sudo'
  // Gated (review I1): a Magus's reap waits for MAGI's own git calls as that Magus, so it never kills one mid-write.
  const launcher = gated(bySudo ? sudoLauncher() : directLauncher)
  // The per-Magus groups and modes on MAGI's folders (runtime/owner.ts), in the container only.
  const own = bySudo ? linuxOwnership() : noOwnership
  // The Project in use (the starting one at first) and which folders MAGI may run on: inside the share, or the folders MAGI checked at start
  // (the starting Project, the sample). Everything per Conversation (workspace, repository, store, plain folder) comes from the
  // Conversation's own Project (runtime/projects.ts projectPaths). S-07: a Project folder without `.git` has MAGI's private store under the
  // data dir, per Project; each Conversation's `source` file says which repository holds its base and merged version (workspace.ts repoOf).
  const projects = new Projects(pool, project.id, { strict: true, shareDir: config.shareDir, trusted: [config.projectDir, join(config.dataDir, 'projects', 'sample')] })
  const paths = projectPaths({ pool, dataDir: config.dataDir, projects, own, limits: config.folderLimits })
  // Agents (and what they started) survive a MAGI that was killed: every process of each Magus user goes before anything starts (ruling 6).
  // installer too: an install script's leftover process from before the stop (task-6-review I1). runner too: every merged service
  // ends with MAGI (spec 2026-12-04-reachable-services §6); this is the only reap of runner (it ends every Conversation's services).
  // synth too: a Synthesizer session cut by the stop (spec 2026-12-09-synthesizer-any-agent).
  for (const id of [...IDS, 'installer' as const, 'runner' as const, 'synth' as const]) await launcher.reap(id).catch((e) => console.error(`reap ${id} at start failed: ${e instanceof Error ? e.message : String(e)}`))
  // Ruling S12: a merged reservation no publish committed (MAGI stopped mid-turn) frees its port.
  await dropReservations(pool).catch((e) => console.error(`dropping service reservations failed: ${e instanceof Error ? e.message : String(e)}`))
  const fromStore = configFromStore(magiConfig)
  // The services the Magi build (spec 2026-12-04-reachable-services): merged ones run as runner (magi-serve), every leased port is probed.
  // Update 2026-12-18 (replaces ruling S8): after the reap above every service is stopped; the merged ones MAGI was running and the user
  // did not stop start again below, once the Hub exists (hub.restartServices). Their last log lines are kept in the database.
  // Ruling S15, decided once here from the launcher choice: in the container a service listens on 0.0.0.0 (Docker forwards the published
  // port to the container's own address, which the probe targets); outside Docker both are 127.0.0.1, never the user's LAN.
  const serviceBind = bySudo ? '0.0.0.0' : '127.0.0.1'
  const services = new ServiceRunner({ launcher, dataDir: config.dataDir, repoOf: paths.repoFor, bindHost: serviceBind, probeHost: bySudo ? ownAddress() : '127.0.0.1', saveLog: (id, lines) => saveServiceLog(pool, id, lines) })
  const live = liveAgents()
  const hub = new Hub({
    pool,
    store,
    ops,
    // Spec 2026-12-18-several-projects: opening a Conversation of another Project switches MAGI to that Project (no restart).
    projects,
    // One ACP driver for every kind. The server checks availability (PUT /api/magi/config and before each start); the start refuses again
    // what may not run here (an agent not installed).
    // Every start is tracked (live): the model listing reaps melchior only while no Conversation's melchior agent is alive.
    startFor: (kind) => {
      const start = startFor(kind, { entry: MAGI_ENTRIES.find((e) => e.id === kind) ?? null, installed: installed.find((a) => a.id === kind) ?? null, launcher, dataDir: config.dataDir })
      return (s) => {
        if (s.id === 'synth') throw new Error('the Synthesizer starts through startSynth')
        return live.track(s.id, start(s))
      }
    },
    // The runtime reads the config first at every start, then availability and the start: the installed list is fresh for both.
    configFor: async (magus) => {
      await refreshInstalled()
      return fromStore(magus)
    },
    keys,
    available: agents,
    dataDir: config.dataDir,
    own,
    // Spec 2026-12-09-synthesizer-any-agent: an ACP session per merge on the agent and model of Settings > Magi > SYNTHESIZER (default:
    // Melchior's), as the Linux user synth, with that agent's key only (the page's, else the file's), in an empty run folder of its own.
    synth: agentSynthesizer({
      // The installed list is read first: availability and the start below use it.
      settings: async () => {
        await refreshInstalled()
        return synthOf(await magiConfig.get())
      },
      available: () => agents(),
      keys,
      nameOf: (kind) => MAGI_ENTRIES.find((e) => e.id === kind)?.name ?? kind,
      start: (kind) => startSynth(kind, { entry: MAGI_ENTRIES.find((e) => e.id === kind) ?? null, installed: installed.find((a) => a.id === kind) ?? null, launcher, dataDir: config.dataDir }),
      folder: synthFolders(config.dataDir, own),
    }),
    prepare: paths.prepare,
    // MAGI runs git only in the Conversation's mirror and its Project (or the Project's store, S-07); in a clone, git runs as its Magus (in the
    // container the one git magi-launch allows, /usr/bin/git).
    versionsFor: async (convId, ws) => gitVersions(await paths.repoFor(convId), ws, convId, mirrorOf(config.dataDir, convId), launcher, bySudo ? '/usr/bin/git' : 'git', await paths.plainFolderOf(convId)),
    budgetUsd: config.budgetUsd,
    // S-07 P18: the folder-changes read goes to the store directly, never through an opened Conversation.
    folderState: paths.folderState,
    mcp: { url: mcpUrl, tokens, grantsOf },
    ext,
    secrets: () => mcpSecrets,
    // A Magus may ask for one file of the user's shared host folder (spec 2026-12-02 §7): MAGI's card, then a copy into its inbox.
    shareDir: config.shareDir,
    // Uploaded files, saved once under <dataDir>/uploads/<conv> (spec §8).
    uploads: new Uploads(pool, config.dataDir, own),
    // Deleting a Conversation: in the container each Magus first clears its own work folders as itself, then MAGI removes the rest (no link followed).
    removeWork: (convId) => removeWorkspace(config.dataDir, convId, bySudo ? magusClearer(launcher, '/usr/bin/git') : undefined),
    ...(bySudo ? { removeTranscript: magusTranscriptRemover(launcher, '/usr/bin/git') } : {}),
    // magi_open_port and magi_declare_service, only with a port pool (MAGI_SERVICE_PORTS not empty).
    ...(config.servicePorts ? { services: { ports: config.servicePorts, host: config.serviceHost, bind: serviceBind, runner: services } } : {}),
    // S-26: whatever the pool setting, a deleted Conversation's folder under /data/services goes.
    serviceRunner: services,
  })
  // Update 2026-12-18: not awaited, a slow export must not hold MAGI's start; each failure is recorded in Operations.
  void hub.restartServices().catch((e) => console.error(`restarting the services failed: ${e instanceof Error ? e.message : String(e)}`))
  // The page shows the locked part with placeholders: the token is masked, the folders are per Conversation.
  const lockedFor = { mcp: { url: mcpUrl, token: '' }, dataDir: config.dataDir, worktree: '<worktree>' }
  const locked: Record<AgentKind, string> = Object.fromEntries(MAGI_ENTRIES.map((e) => [e.id, lockedKeys(e.native, lockedFor)]))
  // S-53: while no password exists, the setup needs a one-time token: written to a 600 file in the data folder and printed here (the
  // server's log), never readable by a Magus. A new one at every start until the password is set.
  const tokenFile = join(config.dataDir, 'setup-token')
  rmSync(tokenFile, { force: true })
  // Also later, when the password row is gone while MAGI runs (review part 1 Minor 1, auth.ts newSetupToken): never an open setup.
  const newSetupToken = () => {
    const token = randomBytes(32).toString('hex')
    rmSync(tokenFile, { force: true })
    const fd = openSync(tokenFile, 'wx', 0o600)
    try {
      writeSync(fd, token + '\n')
    } finally {
      closeSync(fd)
    }
    console.log(`MAGI setup token (asked once, when you set the password): ${token} (also in ${tokenFile})`)
    return { token, done: () => rmSync(tokenFile, { force: true }) }
  }
  // Spec 2026-12-19-initial-password: MAGI_INITIAL_PASSWORD (docker/.env) sets the password when none exists, so no setup token is needed.
  await applyInitialPassword(pool, initialPassword, ops)
  let setupToken: { token: string; done(): void } | undefined
  if (!(await pool.query("select 1 from login where user_id = 'magi'")).rowCount) setupToken = newSetupToken()
  const connectorDeps = { store: connectorStore, makeClient: clientFor, tokens, runner, changed: () => hub.grantsChanged(), ext }
  const app = await buildApp({ pool, store, hub, projectId: project.id, setupToken, newSetupToken, ops, shareDir: config.shareDir,
    // The web build next to the server's (image: /opt/magi/web/dist beside /opt/magi/server/dist/main.js; static.ts).
    webDir: fileURLToPath(new URL('../../web/dist', import.meta.url)),
    connectors: connectorDeps,
    // The Tickets page: the user's own tracker operations (spec 2026-11-13), logged with actor "user".
    tickets: { pool, store: connectorStore, trackerFor },
    // Spec 2026-12-08-requirements-watcher: the timer that reads each active linked Conversation's Ticket.
    watch: true,
    mcps: { store: mcpStore, pool: mcpPool, changed: onMcpsChanged({ readSecrets, ext, grantsChanged: () => hub.grantsChanged() }) },
    // Settings > Agents: the catalog, install, remove, update and model lists (agentsHttp.ts). Install commands run argv only, as
    // `installer` in a staging folder (in the container through sudo + magi-install), with no key in their environment.
    agents: { store: agentStore, magi: magiConfig, keys: agentKeys, dataDir: config.dataDir, keysDir: config.keysDir, io: realInstallIo(fetch, process.env, launcher, { contained: bySudo }), launcher, fetch, changed: refreshInstalled,
      // In the container the listing runs as melchior: its folders go in melchior's models folder (entrypoint.sh), opened to its group.
      ...(bySudo ? { probeDir: join(config.dataDir, 'models', 'melchior') } : {}), own, melchiorBusy: () => live.alive('melchior') },
    magiConfig: {
      store: magiConfig,
      locked,
      agents: async () => {
        await refreshInstalled()
        return agents()
      },
      changed: () => hub.configChanged(),
    },
  })
  // D-08: the Magi's /mcp on its own listener, loopback only (in the container the Magi run beside MAGI; the port is never published).
  const mcpApp = await buildMcpApp({ hub, connectors: connectorDeps })
  await mcpApp.listen({ host: config.host, port: config.mcpPort })
  await app.listen({ host: config.listenHost, port: config.port })
  console.log(`MAGI server listening on ${config.listenHost}:${config.port} (/mcp on ${config.host}:${config.mcpPort}), open http://127.0.0.1:${config.port} · Magi and Synthesizer per Settings > Magi · budget $${config.budgetUsd} per Magus`)

  let closing = false
  const stop = async () => {
    // A second Ctrl+C while closing exits at once.
    if (closing) process.exit(1)
    closing = true
    console.log('MAGI server stopping… (Ctrl+C again to force)')
    // The Magi get up to 6 s each to stop (stdin end → SIGTERM → SIGKILL), in parallel.
    const code = await shutdown(
      [
        // Ruling T3a, spec §6: merged services end with MAGI (each run's process group as runner); never a reap of runner here.
        // In parallel with the Magi (review M2): independent, and both must fit in the deadline.
        ['stop the Magi and the services', () => Promise.all([hub.stop(), services.stopAll()])],
        ['close HTTP', () => app.close()],
        ['close /mcp', () => mcpApp.close()],
        ['close external MCPs', () => mcpPool.closeAll()],
        ['close Postgres', () => pool.end()],
      ],
      { deadlineMs: 10_000, log: (l) => console.error(l) },
    )
    process.exit(code)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
