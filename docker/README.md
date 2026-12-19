# MAGI in Docker

MAGI runs only in Docker: one `docker compose` project with MAGI (server and web page) and its own Postgres. The host needs Docker and nothing else: no host script, no other tool. Everything host-specific is in one settings file, `docker/.env`. The same files work on macOS, Linux and Windows.

## Setup

1. Install Docker: Docker Desktop on macOS and Windows (on Windows, with the WSL 2 backend), Docker Engine with the compose plugin on Linux.
2. Copy `docker/.env.example` to `docker/.env` and fill it in (see below).
3. From the MAGI folder: `docker compose -f docker/compose.yaml up -d --build`
4. Open `http://127.0.0.1:<MAGI_PORT>` (default `http://127.0.0.1:5175`) in the host's browser. The MAGI server serves the page itself. If you set `MAGI_INITIAL_PASSWORD` in `.env` (see below), sign in with it: no setup token, and MAGI then asks you to choose your own password. Otherwise, the first time, the page asks you to choose the login password and for the setup token, which proves you started this MAGI: copy it from the log line "MAGI setup token" (`docker compose -f docker/compose.yaml logs magi`) or from the file `/data/setup-token` in the container (`docker compose -f docker/compose.yaml exec magi cat /data/setup-token`). A new token is made at every start until the password is set.

Stop: `docker compose -f docker/compose.yaml down`. The volumes stay, so MAGI's data and database stay.

## `.env` keys

| Key | What |
|---|---|
| `MAGI_SHARE_DIR` | The one host folder MAGI may see, read and write. MAGI sees nothing of the host outside it. The Magi never touch it directly. To change it, edit `.env` and run `up -d` again. |
| `MAGI_PROJECT_FOLDER` | Your starting Project: the Project MAGI starts on, added to the Projects page at start if it is not there yet. It is no longer the only one: add more on the Projects page ("+ New Project", any folder inside the share) and switch between them by opening a Conversation or pressing Open, with no restart. A folder inside `MAGI_SHARE_DIR`, written relative to it with `/` (`my-repo`, or `work/my-repo`). In a git repository MAGI writes its result there as the git branch `magi/<conversation>`. In a folder without git MAGI keeps the result itself, and your folder changes only when you press Apply (see "Project folders without git" below). Empty: MAGI's own sample Project. MAGI refuses to start, with a clear message, if the value is absolute (`/…`, `C:\…`), contains `..` or `\`, does not exist, or leads outside the share through a link. Changing it later only changes which Project MAGI starts on; the others stay on the Projects page. |
| `MAGI_KEYS_DIR` | The folder with the key files (`anthropic.key`, `openai.key`, `gemini.key`…), usually `~/.magi`. Mounted read-only. |
| `MAGI_PORT` | The port on the host's `127.0.0.1`. MAGI is never published on other addresses. Default `5175`. |
| `MAGI_UID`, `MAGI_GID` | The ids of the `magi` user in the image. Default `1000`. See "Linux" below. |
| `MAGI_SERVICE_PORTS` | The port pool for the services the Magi build, as `A-B` (at most 20 ports). Default `5180-5189`. Empty: no services. See "Services the Magi build" below. |
| `MAGI_SERVICE_HOST` | The host name MAGI writes in a service's address in text (the Synthesizer's answer). Default `127.0.0.1`. |
| `MAGI_MCP_PORT` | The port of MAGI's `/mcp`, the Magi's only way into MAGI, on `127.0.0.1` inside the container. Never published on the host. Default `5176`. Change it only if your service pool holds it (MAGI refuses to start then). |
| `MAGI_INITIAL_PASSWORD` | Optional: the password for your first sign-in, instead of the setup token. Choose your own, at least 12 characters (there is no default password: anyone could guess it, and MAGI runs commands and holds keys). When MAGI starts with no login password yet, it sets this one and marks it **must change**: after you sign in, the only page is "Choose your password" (current, new, new again) until you change it, and every other session ends. Once any password exists the key is ignored, whatever its value, and it never resets or replaces a password. Shorter than 12 characters: MAGI says so in its log, ignores it, and the setup token stays as it is. Empty: the setup token, as before. The value is not logged, not shown in Operations and not given to the Magi. It does stay in `docker/.env` and in `docker inspect` of the container, so remove it from `.env` after the first sign-in (then run `up -d`), and keep `.env` private. |

Write host paths in the host's own form. Only compose reads them. Nothing in the image assumes a host path layout or separator. `MAGI_PROJECT_FOLDER` is not a host path: it is relative to the share and always uses `/`, on Windows too.

**Never share a credential folder or a folder inside one** (`~/.ssh`, `~/.aws`, `~/.config` or any folder in it, `~/.magi`, `~/.claude`…). MAGI refuses a Magus's request for a credential file by the names below the share (`.ssh/…`, `.aws/…`, `*.key`…). Inside such a folder the name that marks it is above the share, so nothing matches. Sharing your home folder or a work folder is fine: the credential folders in it are below the share.

In the examples below, the Project is the folder `my-repo` inside the share (`/Users/you/Work/my-repo`, `/home/you/work/my-repo`, `C:\Users\you\Work\my-repo`).

### macOS

```
MAGI_SHARE_DIR=/Users/you/Work
MAGI_PROJECT_FOLDER=my-repo
MAGI_KEYS_DIR=/Users/you/.magi
MAGI_PORT=5175
MAGI_UID=1000
MAGI_GID=1000
```

Keep `1000` for the ids. Docker Desktop maps file owners by itself.

### Linux

```
MAGI_SHARE_DIR=/home/you/work
MAGI_PROJECT_FOLDER=my-repo
MAGI_KEYS_DIR=/home/you/.magi
MAGI_PORT=5175
MAGI_UID=1001
MAGI_GID=1001
```

Set `MAGI_UID` and `MAGI_GID` to your own ids: run `id -u` and `id -g` as the user who owns the share, not from a root shell (`sudo -i`, `su`, a root login), where they print `0`. MAGI never runs as root: the build and the start stop with an error when an id is `0`. A Linux bind mount keeps numeric owners, so with your ids the files MAGI writes in the share (the `magi/<conversation>` branches) belong to you. After a change, rebuild: `docker compose -f docker/compose.yaml up -d --build`.

**The rule: `MAGI_UID` and `MAGI_GID` are the ids of the user who owns the share and the key files, never `0`.** On Linux the key files in `~/.magi` are `600` (only their owner reads them), so MAGI can read a key only when `MAGI_UID` is that owner; the share works the same way.

**Pinned ids.** Every other user and group of the image has a fixed id in a high range (melchior, balthasar, casper, installer, runner `60001`–`60005` and synth `60011`, each with its own group of the same number; g-magi-all, g-melchior, g-balthasar, g-casper, g-stage `60006`–`60010`, g-synth `60012`, g-agents `60013`), so your own ids (`1000`, `1001`…) are free for `MAGI_UID`/`MAGI_GID`; only `60001`–`60013` are refused at build. The start records the ids in `/data/.magi-ids` and, when they differ from that record (or, on a volume from before the record, from the ids images used until then, `1001`–`1010`), moves the files of `/data` to them by name.

**SELinux** (Fedora, RHEL and others with SELinux enforcing): the container cannot read a bind-mounted folder until it has a container label. Label the share and the keys folder once, as their owner: `chcon -R -t container_file_t /home/you/work /home/you/.magi`. Hosts without SELinux need nothing.

### Windows (Docker Desktop with WSL 2)

Two ways. Both work.

From PowerShell or cmd, with folders on the Windows drive:

```
MAGI_SHARE_DIR=C:\Users\you\Work
MAGI_PROJECT_FOLDER=my-repo
MAGI_KEYS_DIR=C:\Users\you\.magi
MAGI_PORT=5175
MAGI_UID=1000
MAGI_GID=1000
```

From a WSL shell (for example Ubuntu), with folders inside the WSL file system:

```
MAGI_SHARE_DIR=/home/you/work
MAGI_PROJECT_FOLDER=my-repo
MAGI_KEYS_DIR=/home/you/.magi
MAGI_PORT=5175
MAGI_UID=1000
MAGI_GID=1000
```

Keep `1000` for the ids unless confirmed otherwise. If your WSL user has other ids and the share is in the WSL file system, `id -u` and `id -g` in WSL would be right only if Docker Desktop keeps numeric owners on that bind mount, as Linux does. That is not yet confirmed on a Windows host. The check list's owner line (`end to end: the merged branch is in the share's repo…`) shows whether your host keeps owners or maps them.

## Server settings in `compose.yaml`

Compose sets these for the `magi` service (`x-magi-env` in `compose.yaml`), except the two marked "server default": compose does not set those, and the server uses its default. You normally leave them all alone.

| Variable | What |
|---|---|
| `MAGI_DATABASE_PASSWORD_FILE` | The Postgres password file in the `magi-secrets` volume. The server builds its database address from it, so the password is never in an environment variable. |
| `MAGI_DATABASE_HOST` | Server default: `postgres`, the compose service. Not set by compose. Only if Postgres runs under another name, add it under `x-magi-env` in `compose.yaml`. |
| `MAGI_DATABASE_NAME` | Server default: `magi`. Not set by compose. To use another database, add it under `x-magi-env` in `compose.yaml`. The check list sets it for its own server on a separate database. |
| `MAGI_LISTEN_HOST` | The address the server binds inside the container: `0.0.0.0`, so the published `127.0.0.1` port reaches it. |
| `MAGI_KEYS_DIR`, `MAGI_SHARE_DIR` | Where the keys and the share are inside the container (under `/srv/magi-host`). |
| `MAGI_PROJECT_FOLDER` | Passed from `.env`. The server turns it into the starting Project's path inside the share (`/srv/magi-host/share/<folder>`). |
| `MAGI_LAUNCHER` | `sudo`: every agent starts as its Magus's user through `sudo` and `magi-launch`. |
| `MAGI_SERVICE_PORTS`, `MAGI_SERVICE_HOST` | Passed from `.env`: the service port pool and the host name for text addresses. |
| `MAGI_MCP_PORT` | Passed from `.env` (default `5176`): the `/mcp` port, on `127.0.0.1` inside the container. |
| `MAGI_INITIAL_PASSWORD` | Passed from `.env` to the `magi` service only (not to `check`). The server reads it first thing at start and removes it from its own environment, so no process it starts (git, the services, the Magi) inherits it; the Magi's processes get a fixed list of variables anyway. |

## What runs

| Service | What |
|---|---|
| `init` | One shot at every `up`. It creates the Postgres password file in the `magi-secrets` volume if there is none. If the database already exists and the file is gone (a pruned volume), it stops with `database password file missing: …`. It never makes a new password over an existing database: restore the file, or remove the `pg-data` volume to start fresh. |
| `postgres` | MAGI's database, on the project's internal network only. No port on the host. |
| `magi` | The server and the web page, published only on `127.0.0.1:${MAGI_PORT}`, and the service port pool, published only on `127.0.0.1:${MAGI_SERVICE_PORTS}`. Its entrypoint sets up folders as root, then runs the server as the user `magi`. |
| `check` | The container check list (`docker/check.sh`), only with the `check` profile. |

Volumes: `magi-data` (`/data`: installed agents, the Conversations' copies, uploads), `magi-secrets` (the Postgres password, readable only by `magi`), `pg-data` (Postgres). They survive image updates.

Inside the container, the share is at `/srv/magi-host/share` and the keys at `/srv/magi-host/keys`. Both sit under `/srv/magi-host`, a directory only `magi` can open. The Magi run as the users `melchior`, `balthasar` and `casper`, which cannot open it.

**Why `magi` has `NET_ADMIN`.** The Magi run in the same container as MAGI, so without a firewall they could reach MAGI's web port and flood the login, delaying or refusing your own sign-in. The Magi reach MAGI only through `/mcp`, on its own port (`MAGI_MCP_PORT`, `127.0.0.1`, never published). At start the entrypoint, still root, adds `iptables` owner rules: the users `melchior`, `balthasar`, `casper`, `installer`, `runner` and `synth` cannot open a connection to the web port towards any address: the container's own, and any other (on Docker Desktop, `host.docker.internal` forwards the published port back into the container). The rule covers the port inside the container (5175) and the host-side `MAGI_PORT` when it differs, so these users cannot reach an outside service on those two ports either; that is harmless. `magi` and root can. Adding those rules needs the `NET_ADMIN` capability on the container (`cap_add` in `compose.yaml`). The server itself never holds it: it runs as `magi`, without root's capabilities. If the rules cannot be added (for example a Docker Desktop kernel without the owner match), MAGI still starts and writes one line in its log (`could not close the web port …`); the login and the `/mcp` token stay the boundary. The check service has no `NET_ADMIN`, so the check list reports this line as `INFO`.

## Services the Magi build

When the Magi build something that listens on a port (a web app, an API), MAGI gives it a real address on your computer, such as `http://127.0.0.1:5180`.

- **The pool.** Docker cannot publish a port on a running container, so compose publishes a fixed pool when the container starts: `MAGI_SERVICE_PORTS` (default `5180-5189`, at most 20 ports). Each host port is the same number inside the container. MAGI hands the ports out to services and keeps the same port for the same service of a Conversation.
- **127.0.0.1 only.** The pool is published on the host's `127.0.0.1`, never on `0.0.0.0`, like MAGI's own port. A service the Magi wrote is reachable from your computer only, not from your network. Inside the container a service listens on `0.0.0.0:$PORT` (MAGI sets `HOST` and `PORT`), because Docker forwards to the container's network address.
- **Who runs it.** A merged service runs as the user `runner`, through the root-owned helper `magi-serve`, from `/data/services/<conversation>/<name>`. `runner` has its own group only, no key, no access to MAGI's data or to the Magi's homes.
- **Known limits.** Every merged service of every Conversation runs as the same user `runner`: one service can read and rewrite another's files, and signal its processes. `/data/services` has no disk limit: a service can fill the `magi-data` volume.
- **Changing the pool.** Edit `MAGI_SERVICE_PORTS` in `docker/.env` and run `docker compose -f docker/compose.yaml up -d` again: compose recreates the container with the new ports. If a port in the pool is already taken on your computer, the start fails; pick another range. Empty turns services off (compose still publishes the default range, and MAGI uses none of it).
- **MAGI on another computer.** The addresses are on that computer's `127.0.0.1`. Open them through an SSH tunnel that forwards the pool too, for example `ssh -L 5175:127.0.0.1:5175 -L 5180:127.0.0.1:5180 -L 5181:127.0.0.1:5181 you@host` (one `-L` per port you use). The web page builds its links from the address you opened it with, so they work through the tunnel. Text addresses use `MAGI_SERVICE_HOST`: keep `127.0.0.1` when you tunnel, or set the name you reach the host by.

## Project folders without git

`MAGI_PROJECT_FOLDER` may be a plain folder, with no git repository. MAGI never creates a `.git` in it and you never need git.

- **Where the versions live.** When a Conversation starts, MAGI copies the folder's files into its own private store, `/data/store/<project>.git` in the `magi-data` volume (owned by `magi`, mode 700). The Magi work on copies made from that store, never on your folder. The merged version is kept in the store too.
- **What is left out.** Files your `.gitignore` names, files that look like credentials (`.env`, `*.key`, `id_rsa`, `.ssh/…`…) and sub-folders that hold their own git repository are not copied. The Conversation's first lines name the credentials and repositories it left out. A folder over 500 MB or 50000 files is refused, naming its biggest entries (server settings `MAGI_FOLDER_MAX_MB` and `MAGI_FOLDER_MAX_FILES`, not set by compose: add them under `x-magi-env` in `compose.yaml` to change them).
- **Apply.** After a merge the page shows a "Merged version" card: how many files are still to write, and "Apply to folder". The first Apply of a Conversation writes what the merged version changes from the folder as the Conversation began; each later Apply writes only what the later merges changed since the last Apply. The card opens the list (`A` added, `M` modified, `D` deleted); Apply writes it to your folder. Apply writes nothing, and names the paths, when you changed one of those files since the Conversation began (or, after an Apply, since the last Apply), when a file the merge adds is already in the folder (an ignored or credential file included) and the merge does not remove exactly that file, or when a name is a link, differs from another only by case, is reserved by git (`.git` and its look-alikes) or is not valid on Windows. If the merged version changed since you opened the list, Apply asks you to look again. Once applied the button says "Applied" and the list shows what that Apply wrote.
- **Undo.** Before each Apply MAGI saves in the store a copy of the files it would copy at a Conversation's start, as they are at that moment (`refs/magi/before-apply/<conversation>/<n>`, `n` counting the Applies of that Conversation from 1). Files your `.gitignore` names, files that look like credentials and sub-folders with their own git repository are not in that copy (Apply never overwrites those anyway). There is no restore button yet.
- **Owners and modes.** MAGI reads the folder as `magi`. Apply writes a modified file anew (removes it, then creates it), so every file Apply adds or modifies belongs to `magi` inside the container (the host sees `MAGI_UID`/`MAGI_GID`, or the mapping of Docker Desktop), with the default mode; MAGI then puts back the executable bit a modified file had, unless the merged version changes it. Files Apply does not touch keep their owner and mode.

## Host notes

- **Windows performance.** A share on the Windows drive (`C:\…`) goes through a slow file bridge. Git and the Magi's work are much faster when the share is inside the WSL file system (`/home/you/…` in WSL, `\\wsl$\<distro>\home\you\…` from Windows). Keep the share in WSL when you can. MAGI works with both.
- **Line endings (CRLF).** MAGI itself writes LF; the line endings in your checkout are git's decision. In a git Project MAGI writes its result only as a git branch (`magi/<conversation>`), never as loose files. In a folder without git, Apply writes the files as the merged version holds them, with no line-ending conversion of MAGI's own, unless the folder's own `.gitattributes` asks git to convert them (`text`, `eol`, `working-tree-encoding`, `ident`): git applies it both when MAGI copies the folder and when Apply writes. If you check the branch out on Windows, git decides the line endings. To avoid line-ending-only changes, put a `.gitattributes` file in the Project (for example `* text=auto`), or set `git config core.autocrlf true` in that repository on Windows (`input` on macOS and Linux). The image strips CRLF from its own scripts, so a Windows checkout of MAGI itself is fine.
- **Case.** macOS and Windows folders are usually case-insensitive. Two files whose names differ only in case (`Readme.md`, `README.md`) can live in a branch, but cannot both be checked out there. Avoid such names in a Project you use from macOS or Windows.
- **Permissions and links.** Windows folders may have no Unix permission bits and no symbolic links. MAGI never relies on the share's own permission bits: the protection is the container's 700 directory.

## The check list

The same command on every host, Windows included:

```
docker compose -f docker/compose.yaml --profile check run --rm --build check
```

It needs `docker/.env` filled in, with an `anthropic.key` file in `MAGI_KEYS_DIR`. A fake key is enough: the check never calls a model and never prints a key. It needs network access: one line installs a real agent distributed with uv from the agent registry (free, no model call), under the id `check-uv`, and removes it. It takes a few minutes (it builds the image).

The check shares the `magi` service's data volume and database, and its own server start empties the install staging and the Magi homes there. So it refuses to run (one `FAIL` line, exit 1) while `magi` of the same compose project is up: stop it first (`docker compose -f docker/compose.yaml stop magi`), or run the check under another project name (`docker compose -p magi-check -f docker/compose.yaml --profile check run --rm --build check`), which has its own volumes.

It prints one line per check, `PASS <name>` or `FAIL <name>: <why>`. It ends with `all checks passed` and exit code 0, or with `<n> check(s) failed` and a non-zero exit code. Send the whole output when something fails.

The last lines are an end-to-end run over HTTP. The check starts a second MAGI server in its container, on a separate database (`magi_check_e2e`) and with fake keys, so your login, Conversations and keys are not touched. It makes a small git folder `.magi-check-e2e` in your share, sets the login, adds a fake agent, opens a Conversation on that folder, and runs one turn. Then it checks the `magi/<conversation>` branch in that folder and its owner: on Linux, `MAGI_UID:MAGI_GID`; on Docker Desktop, which maps owners itself, the same owner as a file `magi` writes there directly. At the end it removes the folder, the fake agent and the database.

Expected output, in this order (83 checks and four `INFO` lines, generated from `docker/check.sh`). The first `INFO` line says the web port's owner rules could not be added in the check container (it has no `NET_ADMIN`; with them in place it is a `PASS` line). The second shows the pid MAGI spawns for a merged service (sudo's) and the process group `magi-serve` names; its numbers change from run to run. The third names the registry agent the real uv install used. The fourth counts the installed agents whose bin the Magi were tested on:

```
PASS magi uid matches MAGI_UID
PASS entrypoint drops to magi
PASS MAGI start leaves no process of a Magus
PASS MAGI start empties the Magi homes and staging, never through a link
PASS existing db + missing password file fails clearly
PASS server listens only via published 127.0.0.1
PASS postgres not reachable from host
PASS magi reads the host folder
PASS agent runs as the Magus
PASS key reaches the agent through the environment
PASS a variable not named in --preserve-env is not passed
PASS magus cannot read the host folder
PASS magus cannot read the key file
PASS magus cannot write in the agents folder
PASS magus has no sudo
PASS magi cannot launch outside /data/agents
PASS magi cannot run another command as a Magus
PASS magi cannot run the launcher as root
PASS key not in sudo argv
PASS magi-launch ignores a hostile PATH and BASH_ENV
PASS entrypoint does not follow a symlink planted in /data
PASS stopping an agent ends the Magus process
PASS model listing as melchior can use its working folder, and magi removes its leftovers
PASS magus cannot replace locked settings
PASS magus can write its own state file in the config dir
PASS melchior cannot read balthasar's clone or config dir
PASS magi can read and write every clone
PASS a Magus cannot read another Magus's or MAGI's files under /data by a guessed path
PASS stopping an agent leaves no process of that Magus
PASS reaping a Magus kills no other user's process
PASS ownership never follows a symlink planted by a Magus
PASS ownership walk ignores an intermediate directory swapped for a symlink
PASS magi-launch allows git as the Magus besides the agents, nothing else
PASS an agent's own git works in its clone
PASS a hook or core.fsmonitor planted by a Magus in its clone never runs as magi
PASS share: a peer's commit is readable in the Magus's clone (git show as casper)
PASS publish writes magi/<conv> into the Project, and the clones are separate repositories
PASS a Magus cannot push to the Project
PASS a Magus's reap waits for MAGI's git as that Magus (no killed git, no stale index.lock)
PASS installer cannot read keys, /data/work, the pg password
PASS magi reads the key mount read-only (write fails)
PASS a Magus cannot read the key mount
PASS magi-install runs only npm, uv, tar or unzip as installer, with cwd inside /data/staging/<id>/<version>
PASS a link planted in staging never brings a key into /data/agents
PASS installer cannot redirect staging with a symlink
PASS install leaves no installer process
PASS a killed install's staging is released and cleared before the next install
PASS magi cannot run magi-launch as installer
PASS gemini system settings dir is root-owned and not writable by the Magus
PASS a Magus curl to /api/conversations gets 401
INFO a Magus uid cannot connect to the web port: the owner rules could not be applied here, so the Magi still reach the web port (<entrypoint log line>)
PASS a Magus uid reaches /mcp on its own port
PASS magi reaches the web port
PASS a request with a foreign Host header gets 403 forbidden host
PASS a Magus-only inbox file is not readable by the other Magi
PASS a Magus-only file is not readable by the other Magi
PASS deleting a Conversation removes files a Magus locked with its own group
PASS a Magus's HOME is its own and not readable by the other Magi
PASS git on a Project owned by another uid works
PASS the server serves the web page at / without a login, and an unknown /api path stays JSON
PASS end to end: login setup over HTTP, then the session cookie opens the API
PASS end to end: a Conversation on a Project from a folder in the share
PASS end to end: a fake-agent turn runs as the Magus through sudo
PASS end to end: the merged branch is in the share's repo, owned like magi's own files (MAGI_UID where the host keeps owners)
PASS every published port is on 127.0.0.1, the service pool included
PASS the /mcp port is not published
PASS runner is not root and is in no group but its own
PASS runner cannot read the database password, a key file or a Magus home
PASS magi-serve refuses a folder outside /data/services/<conv>/<name>, a planted link, shell metacharacters and a cwd with .. or absolute, changing nothing
PASS magi-serve stop cannot kill a magi process
PASS magi-serve prepare + run answers HTTP 200 on the first pool port, as runner, and stop ends it
PASS magi-serve run: the pid it names leads the service's group; it gets only HOST PORT MAGI_SERVICE_COMMAND HOME PATH LANG and runner's group
INFO magi-serve run: sudo pid <n>, service pgid <m>
PASS magi-serve clean removes the Conversation folder
PASS magi-launch passes the agent no SUDO_*, MAIL or LD_* variable
PASS magi-install and magi-serve drop LD_* before running any tool
PASS the image has unzip, and magi-install runs it as installer
PASS a killed release leaves no installer process
PASS the /data permission sweep runs once per image version
PASS a real uv install keeps every link and its Python inside /data/agents/<id>
INFO real uv install: <agent id> <version> <package>
PASS plain folder owned by another uid: snapshot, merge and Apply, a second Apply, a user edit refused, with no .git in the folder
PASS the image ids are the pinned ones and match the record /data/.magi-ids
PASS a start with no id record gives the agents entries back their group g-magi-all
PASS the Magi can run an installed agent's bin
INFO the Magi can run an installed agent's bin: <n> installed version(s) in /data/agents tested besides the scratch one
PASS a start with an id record in another layout moves the files by name
all checks passed
```
