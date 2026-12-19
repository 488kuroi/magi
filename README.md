<p align="center">
  <img src="brand/magi-logo-transparent.png" alt="MAGI — made for nerds by nerds" width="320">
</p>

<h1 align="center">MAGI</h1>

<p align="center"><b>Three minds. One answer.</b><br>Three AI coding agents work on your request in parallel, judge each other's work and merge the best of it.</p>

<p align="center"><i>Beta 0.1.0 — a personal study project. See the <a href="#disclaimer">disclaimer</a>.</i></p>

<p align="center"><img src="screenshots/home.png" alt="The MAGI home: the three Magi, their vote and the console" width="900"></p>

---

## What it is

MAGI is a self-hosted web app that runs **three AI coding agents at once** on the same request:
**MELCHIOR**, **BALTHASAR** and **CASPER**. Each one can be a different agent (Claude Code, Codex and others) with a different
model, so you get three independent attempts instead of one.

Then they deliberate:

1. **Work.** Each Magus works in its own copy of your Project.
2. **Judge.** Each Magus reads the others' work and scores it.
3. **Merge.** The best parts are merged into one version, and the others check the merge.
4. **Publish.** The result lands on a git branch `magi/<conversation>`, or, in a folder without git, waits for you to press Apply.
5. **Answer.** A Synthesizer writes one reply instead of three.

Your own work is never overwritten.

## Features

- **Any agent, any model** per Magus, and for the Synthesizer. API keys are set from the Agents page.
- **Real boundaries.** Each Magus runs as its own Linux user in the container. It cannot read MAGI's key files or the other Magi's
  copies. Risky commands and tracker writes wait for your approval, unless you turn AUTO on.
- **Projects.** Git repositories and plain folders. Several Projects, switched without a restart.
- **Tickets.** Linear and Jira: read and edit Tickets, start a Conversation from one, get a notice when its requirements change, and
  move it to review with one click after a publish. MAGI never moves a Ticket by itself.
- **Services.** When the Magi build an app, MAGI runs it on a port of its own so you can open it in the browser. Services restart
  with MAGI.
- **Operations.** One history of what happened: sign-ins, Apply, services, agents, credentials and tracker writes.
- **Languages.** English, Italian, French, German and Spanish.

## Install

MAGI runs only in Docker. The host needs Docker and nothing else.

1. Install Docker: Docker Desktop on macOS and Windows (WSL 2 backend), Docker Engine with the compose plugin on Linux.
2. Copy `docker/.env.example` to `docker/.env` and fill it in. The important keys:
   - `MAGI_SHARE_DIR`: the one host folder MAGI may see. Your Projects must be inside it.
   - `MAGI_PROJECT_FOLDER`: the Project MAGI starts on, relative to the share (`my-repo`). Empty: a sample Project.
   - `MAGI_KEYS_DIR`: a folder for key files, usually `~/.magi`.
   - `MAGI_INITIAL_PASSWORD` (optional): a password of your own choice, at least 12 characters, for your first sign-in. There is no default password. MAGI makes you change it right after you sign in. Remove it from `.env` afterwards.
3. Start it from the MAGI folder:

   ```sh
   docker compose -f docker/compose.yaml up -d --build
   ```

4. Open <http://127.0.0.1:5175>. If you set `MAGI_INITIAL_PASSWORD`, sign in with it and choose your own password when MAGI asks. Otherwise, choose your password the first time: the page asks for the setup token, which is in the log:

   ```sh
   docker compose -f docker/compose.yaml logs magi | grep "setup token"
   ```

Every setting, and the notes for Linux and Windows hosts, are in [`docker/README.md`](docker/README.md).

## First steps

1. **Give the Magi a brain.** Open **Agents**, paste the API key of each agent you want to use (Claude Code, Codex…) and press Save.
   MAGI installs the agent and checks the key. Keys are stored encrypted and never shown again.

   <img src="screenshots/agents.png" alt="The Agents page" width="700">

2. **Pick who is who.** Open **Magi** and choose the agent and the model of MELCHIOR, BALTHASAR, CASPER and the Synthesizer. Mixing
   vendors gives the most independent opinions.
3. **Start a Conversation.** On the home page, write what you want, for example *"create a React app with a counter and +1 / −1
   buttons"*, and send it. The three Magi start at once; the console shows each one's work, then the vote and the merge.
   - Commands outside a Magus's own copy wait for your approval on a card. Turn **AUTO** on to let them run.
   - If the merge fails (for example a vendor's credit ran out), press **Retry merge** instead of writing the request again.
4. **Get the result.** In a git Project, check out the branch `magi/<conversation>` to try it. In a plain folder, review the changes
   and press **Apply** to write them.
5. **Open what they built.** If the Magi built an app, **Services** shows it running with a link.

   <img src="screenshots/services.png" alt="A service built by the Magi, running" width="700">
   <img src="screenshots/built-app.png" alt="The app the Magi built" width="420">

6. **Optional: work from Tickets.** In **Connectors**, connect Linear or Jira. Then open a Ticket on the **Tickets** page and start a
   Conversation from it.
7. **More Projects.** In **Projects**, add any folder inside the shared folder and switch between them without a restart.

You can change your display name, password and language in **Profile**.

## Known limits

- One user per installation, sign-in with a password.
- One Conversation runs at a time.
- The page is served only on the computer MAGI runs on (`127.0.0.1`).
- Tested end to end on macOS. Linux and Windows hosts are not tested yet.
- Each Magus calls its vendor's API with your keys: a turn costs three agents' calls plus the merge and the Synthesizer.

## Contributing

MAGI is still growing, and contributions are welcome: bug reports, ideas, documentation and code.

- **Issues:** open one for a bug (what you did, what you expected, what happened, your OS) or to propose an idea before a large change.
- **Pull requests:** keep each one focused on one change and explain why it is needed. Add or update the tests it touches.
- **Tests:** the server tests need the Postgres container described in [`server/README.md`](server/README.md) (`cd server && npm test`); the web tests run with `cd web && npx tsc -b && node --test test/*.test.ts`. [`docker/README.md`](docker/README.md) explains the full container check.
- **Keys:** never put a real API key in an issue, a pull request or a test. Use obviously fake values.

By contributing you agree that your contribution is released under the MIT license.

## Changelog

See [`CHANGELOG.md`](CHANGELOG.md).

## License

MIT. See [`LICENSE`](LICENSE).

## Disclaimer

MAGI is a personal study project, not a commercial product. Its name, the three Magi (MELCHIOR, BALTHASAR, CASPER), its design
and its philosophy are a tribute to *Neon Genesis Evangelion*. It is not affiliated with or endorsed by the series' creators or rights
holders. All trademarks belong to their respective owners.
