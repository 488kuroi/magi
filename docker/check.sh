#!/bin/bash
# check.sh — the container facts MAGI relies on, one line each: "PASS <name>" or "FAIL <name>: <why>".
# Exits non-zero on any FAIL. Runs as root in the compose service `check` (same image as `magi`):
#   docker compose -f docker/compose.yaml --profile check run --rm check
# Later tasks append their lines at the end (before the summary).
# Never prints a key: key values are compared by hash only.
set -u

FAILS=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1: $2"; FAILS=$((FAILS + 1)); }

EXPECT_UID=${MAGI_UID:-1000}
EXPECT_GID=${MAGI_GID:-1000}
COMPOSE=${MAGI_CHECK_COMPOSE:-/opt/magi/compose/compose.yaml}
SHARE=/srv/magi-host/share
KEYS=/srv/magi-host/keys
KEY_FILE=$KEYS/anthropic.key
PG_DATA=${MAGI_PG_DATA:-/pg-data}
PORT=5175
# The Magi's /mcp port (D-08): 127.0.0.1 inside the container, never published.
MCP_PORT=${MAGI_MCP_PORT:-5176}
# The web page's host-side port (compose: docker/.env MAGI_PORT); the entrypoint closes it to the Magi too (review I-1).
PUB_PORT=${MAGI_PUBLISHED_PORT:-$PORT}
FAKE=/data/agents/check-fake
TMP=$(mktemp -d)
SERVER_PID=

E2E_PID=
cleanup() {
  [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null && wait "$SERVER_PID" 2>/dev/null
  [ -n "$E2E_PID" ] && kill "$E2E_PID" 2>/dev/null && wait "$E2E_PID" 2>/dev/null
  rm -rf "$FAKE" "$TMP"
}
trap cleanup EXIT

# Review part 2 m12: the check shares magi's /data and database. Its own server start empties /data/staging and the Magi homes,
# replaces the setup-token file and drops service reservations, which would break a live install or Conversation. So it refuses to
# run while this compose project's `magi` service is up (Docker's own DNS on the shared network names only running containers: the
# same on every host). Run it with magi stopped, or under another project name (-p), which has its own volumes.
if getent hosts magi >/dev/null 2>&1; then
  echo "FAIL the check refuses to run while this project's magi service is up: it shares magi's /data and database, and its server start would empty the live install staging. Stop it first (docker compose -f docker/compose.yaml stop magi), or run the check under another project name (docker compose -p magi-check ...)."
  trap - EXIT; rm -rf "$TMP"   # nothing of the check's own in the shared /data either
  exit 1
fi

# Run a command as magi, the way the entrypoint starts the server (its umask included).
as_magi() { (umask 007; setpriv --reuid=magi --regid=magi --init-groups env HOME=/home/magi "$@"); }
sha() { sha256sum | cut -d' ' -f1; }
one_line() { tr '\n' ' ' | cut -c1-200; }
# D-08: the owner rules the entrypoint adds (docker/entrypoint.sh): one per Magus, installer, runner and synth, on MAGI's web port (and the
# host-side port when it differs), towards any destination (review I-1: a rule limited to local addresses does not count), in either
# iptables backend. Without NET_ADMIN (the check service has none: only magi's has it) or the owner match, there are none.
web_rules_present() {
  local c rules u p
  for c in iptables iptables-legacy; do
    command -v "$c" >/dev/null 2>&1 || continue
    rules=$("$c" -w 5 -S OUTPUT 2>/dev/null) || continue
    for u in melchior balthasar casper installer runner synth; do
      for p in $PORT $PUB_PORT; do
        echo "$rules" | grep -v -- '--dst-type' | grep -q -- "--dport $p .*--uid-owner $(id -u "$u") .*-j REJECT" || continue 3
      done
    done
    return 0
  done
  return 1
}

# --- users --------------------------------------------------------------------------------------------------------

name='magi uid matches MAGI_UID'
if ! id magi >/dev/null 2>&1; then fail "$name" 'no user magi'
elif [ "$(id -u magi)" != "$EXPECT_UID" ] || [ "$(id -g magi)" != "$EXPECT_GID" ]; then
  fail "$name" "magi is $(id -u magi):$(id -g magi), expected $EXPECT_UID:$EXPECT_GID"
else pass "$name"; fi

# --- the entrypoint: set-up as root, then the server as magi --------------------------------------------------------

# Leftovers of an earlier run, for the line 'MAGI start empties the Magi homes and staging, never through a link' below: start files a
# Magus left in its home (one under a folder it locked 000), a staging tree like a killed install's (a 000 folder of installer's), and
# a link in staging to a folder of root's that must survive.
KEEP=/var/tmp/magi-check-keep
rm -rf "$KEEP"; mkdir -p "$KEEP"; echo keep >"$KEEP/keep"
setpriv --reuid=melchior --regid=melchior --init-groups -- bash -c 'h=/home/melchior; echo "echo planted" >"$h/.bashrc"; printf "[core]\n\tpager = planted\n" >"$h/.gitconfig"
  mkdir -p "$h/.check-locked/d" && echo x >"$h/.check-locked/d/f" && chmod 000 "$h/.check-locked/d" "$h/.check-locked"' 2>/dev/null
setpriv --reuid=casper --regid=casper --init-groups -- bash -c 'echo registry=http://planted.invalid/ >/home/casper/.npmrc' 2>/dev/null
# The Synthesizer's user (spec 2026-12-09-synthesizer-any-agent): a start file in its home and a run folder a cut session left.
setpriv --reuid=synth --regid=synth --init-groups -- bash -c 'echo "echo planted" >/home/synth/.bashrc' 2>/dev/null
mkdir -p /data/synth/check-stale/work && echo x >/data/synth/check-stale/work/f && chown -R synth:g-synth /data/synth/check-stale 2>/dev/null
mkdir -p /data/staging/check-stale/1.0.0/deep; echo x >/data/staging/check-stale/1.0.0/deep/f
chown -R installer:g-stage /data/staging/check-stale/1.0.0; chmod 000 /data/staging/check-stale/1.0.0/deep
ln -sfn "$KEEP" /data/staging/check-stale-link
planted_homes=no; [ -e /home/melchior/.check-locked ] && [ -f /home/casper/.npmrc ] && [ -f /home/synth/.bashrc ] && [ -f /data/synth/check-stale/work/f ] && planted_homes=yes

name='entrypoint drops to magi'
if [ ! -x /usr/local/bin/magi-entrypoint ]; then fail "$name" 'no /usr/local/bin/magi-entrypoint'
else
  # A process of melchior left from an earlier run (MAGI killed while its agents ran): the server's start must end it (ruling 6).
  # Detached (setsid -f), so it is not this script's child.
  setsid -f setpriv --reuid=melchior --regid=melchior --init-groups -- bash -c 'exec -a check-stray-at-start sleep 600' </dev/null >/dev/null 2>&1
  sleep 0.3
  stray_at_start=$(pgrep -u melchior -f check-stray-at-start)
  /usr/local/bin/magi-entrypoint >"$TMP/server.log" 2>&1 &
  SERVER_PID=$!
  ip=$(hostname -i 2>/dev/null | cut -d' ' -f1)
  up=no
  for _ in $(seq 1 60); do
    kill -0 "$SERVER_PID" 2>/dev/null || break
    if node -e 'fetch(process.argv[1]).then(()=>process.exit(0),()=>process.exit(1))' "http://$ip:$PORT/" 2>/dev/null; then up=yes; break; fi
    sleep 0.5
  done
  user=$(ps -o user= -p "$SERVER_PID" 2>/dev/null | tr -d ' ')
  uid=$(ps -o uid= -p "$SERVER_PID" 2>/dev/null | tr -d ' ')
  cmd=$(ps -o args= -p "$SERVER_PID" 2>/dev/null)
  if [ "$up" != yes ]; then fail "$name" "server not answering on the container address $ip:$PORT; log: $(tail -n 3 "$TMP/server.log" | one_line)"
  elif [ "$user" != magi ] || [ "$uid" != "$EXPECT_UID" ]; then fail "$name" "server pid $SERVER_PID runs as ${user:-?} (uid ${uid:-?})"
  elif [[ $cmd != *node*dist/main.js* ]]; then fail "$name" "the entrypoint's pid is not the server (exec missing): $cmd"
  else pass "$name"; fi
fi

# Task 4 (ruling 6), here rather than at the end: it needs the server's start above, and later lines kill melchior's processes.
name='MAGI start leaves no process of a Magus'
if [ -z "${stray_at_start:-}" ]; then fail "$name" 'the leftover melchior process never started (the check proves nothing)'
elif [ "${up:-no}" != yes ]; then pkill -KILL -f check-stray-at-start; fail "$name" 'the server did not start'
elif pgrep -u melchior -f check-stray-at-start >/dev/null; then pkill -KILL -f check-stray-at-start; fail "$name" 'a melchior process from before the start is still alive'
else pass "$name"; fi

name="MAGI start empties the Magi homes, synth's home, staging and /data/synth, never through a link"
# The server's start (the entrypoint with no arguments, above) removes what a Magus left in its home and what an install left in
# staging; the homes and /data/staging stay, with their owners and modes; the link's target is untouched.
bad=
[ "$planted_homes" = yes ] || bad="$bad [the leftovers were not planted: the check proves nothing]"
for f in /home/melchior/.bashrc /home/melchior/.gitconfig /home/melchior/.check-locked /home/casper/.npmrc /home/synth/.bashrc /data/synth/check-stale /data/staging/check-stale /data/staging/check-stale-link; do
  { [ -e "$f" ] || [ -L "$f" ]; } && bad="$bad [left: $f]"
done
for m in melchior balthasar casper synth; do [ "$(stat -c '%a %U' "/home/$m" 2>/dev/null)" = "700 $m" ] || bad="$bad [/home/$m is $(stat -c '%a %U' "/home/$m" 2>&1)]"; done
[ "$(stat -c '%a %U %G' /data/staging 2>/dev/null)" = '2750 magi g-stage' ] || bad="$bad [/data/staging is $(stat -c '%a %U %G' /data/staging 2>&1)]"
[ "$(stat -c '%a %U %G' /data/synth 2>/dev/null)" = '3770 magi g-synth' ] || bad="$bad [/data/synth is $(stat -c '%a %U %G' /data/synth 2>&1)]"
[ "$(cat "$KEEP/keep" 2>/dev/null)" = keep ] || bad="$bad [the link's target lost its file]"
rm -rf /data/staging/check-stale /data/staging/check-stale-link "$KEEP"
if [ "${up:-no}" != yes ]; then fail "$name" 'the server did not start'
elif [ -n "$bad" ]; then fail "$name" "$bad"
else pass "$name"; fi

name='existing db + missing password file fails clearly'
missing=$TMP/secrets/pg-password
mkdir -p "$TMP/secrets"
if [ ! -e "$PG_DATA/PG_VERSION" ]; then fail "$name" "pg-data at $PG_DATA holds no database (PG_VERSION missing)"
elif [ ! -x /usr/local/bin/magi-entrypoint ]; then fail "$name" 'no /usr/local/bin/magi-entrypoint'
else
  init_out=$(MAGI_DATABASE_PASSWORD_FILE=$missing MAGI_PG_DATA=$PG_DATA timeout 20 /usr/local/bin/magi-entrypoint init 2>&1); init_rc=$?
  init_made=no; [ -e "$missing" ] && init_made=yes
  srv_out=$(MAGI_DATABASE_PASSWORD_FILE=$missing timeout 20 /usr/local/bin/magi-entrypoint 2>&1); srv_rc=$?
  want="database password file missing: $missing"
  if [ "$init_made" = yes ]; then fail "$name" 'init generated a new password over an existing database'
  elif [ $init_rc -eq 0 ] || [[ $init_out != *"$want"* ]]; then fail "$name" "init exit $init_rc: $(echo "$init_out" | one_line)"
  elif [ $srv_rc -eq 0 ] || [ $srv_rc -eq 124 ] || [[ $srv_out != *"$want"* ]]; then fail "$name" "server start exit $srv_rc: $(echo "$srv_out" | one_line)"
  else pass "$name"; fi
fi

# --- the compose file ---------------------------------------------------------------------------------------------

# The compose file and the override files compose adds by itself when it runs without -f in this folder (the whole folder is mounted
# read-only at /opt/magi/compose). A file named with another -f, or with COMPOSE_FILE, is not seen here.
compose_files() {
  local d f
  echo "$COMPOSE"
  d=$(dirname "$COMPOSE")
  for f in compose.override.yaml compose.override.yml docker-compose.override.yaml docker-compose.override.yml; do
    [ -r "$d/$f" ] && echo "$d/$f"
  done
}

# "<service> <published port>" for each entry of a service's `ports:` list, in every compose file; "<service> NETWORK_MODE_HOST"
# for a service on the host's network (every port it opens is then on the host, published or not).
ports_of() {
  local f
  compose_files | while IFS= read -r f; do
    tr -d '\r' <"$f" | awk '
      /^[^ #]/ { top = $1; inports = 0 }
      top == "services:" && /^  [A-Za-z0-9_.-]+:/ { svc = $1; sub(/:.*/, "", svc); inports = 0 }
      top == "services:" && /^    network_mode:/ { v = $0; sub(/^    network_mode: */, "", v); gsub(/["'\'' ]/, "", v); if (v == "host") print svc " NETWORK_MODE_HOST"; inports = 0; next }
      top == "services:" && /^    ports:/ { v = $0; sub(/^    ports: */, "", v); if (v != "") print svc " INLINE:" v; inports = 1; next }
      inports && /^      - / { v = $0; sub(/^      - */, "", v); gsub(/["'\'' ]/, "", v); print svc " " v; next }
      inports && /^    [A-Za-z]/ { inports = 0 }
    '
  done
}

name='server listens only via published 127.0.0.1'
if [ ! -r "$COMPOSE" ]; then fail "$name" "compose file not readable at $COMPOSE"
else
  ports=$(ports_of)
  bad=$(echo "$ports" | awk 'NF && !($1 == "magi" && $2 ~ /^127\.0\.0\.1:/)')
  if [ -z "$(echo "$ports" | awk '$1 == "magi"')" ]; then fail "$name" 'service magi publishes no port'
  elif [ -n "$bad" ]; then fail "$name" "published elsewhere: $(echo "$bad" | one_line)"
  elif mapfile -t cfiles < <(compose_files) && grep -q '0\.0\.0\.0:' "${cfiles[@]}"; then fail "$name" 'a 0.0.0.0 host bind is in a compose file'
  else pass "$name"; fi
fi

name='postgres not reachable from host'
if [ ! -r "$COMPOSE" ]; then fail "$name" "compose file not readable at $COMPOSE"
elif [ -n "$(ports_of | awk '$1 == "postgres"')" ]; then fail "$name" "postgres publishes: $(ports_of | awk '$1 == "postgres" {print $2}' | one_line)"
else pass "$name"; fi

# --- the probe's facts (research/2026-12-02-docker-users-probe.md) -------------------------------------------------

# A fake agent under /data/agents, run as a Magus through sudo + magi-launch; it reports what it can reach.
if id magi >/dev/null 2>&1 && [ -d /data/agents ]; then
  mkdir -p "$FAKE"
  cat >"$FAKE/agent.sh" <<'AGENT'
#!/bin/bash
echo "whoami=$(whoami)"
echo "keyhash=$(printf %s "${ANTHROPIC_API_KEY:-}" | sha256sum | cut -d' ' -f1)"
echo "other=${OTHER_SECRET:-<none>}"
ls /srv/magi-host/share >/dev/null 2>&1 && echo "share_list=READABLE" || echo "share_list=blocked"
if [ -n "${1:-}" ]; then cat "/srv/magi-host/share/$1" >/dev/null 2>&1 && echo "share_file=READABLE" || echo "share_file=blocked"; fi
cat /srv/magi-host/keys/anthropic.key >/dev/null 2>&1 && echo "keyfile=READABLE" || echo "keyfile=blocked"
echo x >/data/agents/check-fake/tamper 2>/dev/null && echo "agents_dir=WRITABLE" || echo "agents_dir=readonly"
echo x >/data/agents/check-tamper 2>/dev/null && echo "agents_root=WRITABLE" || echo "agents_root=readonly"
sudo -n -l >/dev/null 2>&1 && echo "magus_sudo=HAS" || echo "magus_sudo=none"
[ "${2:-}" = sleep ] && sleep 3
exit 0
AGENT
  chown -R magi:magi "$FAKE"; chmod 755 "$FAKE" "$FAKE/agent.sh"
fi
# A file at the top of the share, to try opening a file in it (a folder would make the try pass trivially; no file there: only the
# listing is tried).
entry=$(find "$SHARE" -mindepth 1 -maxdepth 1 -type f -printf '%f\n' 2>/dev/null | head -n 1)
# shellcheck disable=SC2016
launch='ANTHROPIC_API_KEY="$(cat /srv/magi-host/keys/anthropic.key)" OTHER_SECRET=nope sudo -n -u melchior --preserve-env=ANTHROPIC_API_KEY,PATH /usr/local/bin/magi-launch /data/agents/check-fake/agent.sh "$@"'
agent_out=$(as_magi bash -c "$launch" _ "$entry" 2>&1)
got() { echo "$agent_out" | sed -n "s/^$1=//p" | head -n 1; }
why_agent="agent did not run: $(echo "$agent_out" | one_line)"

name='magi reads the host folder'
if as_magi ls -A "$SHARE" >/dev/null 2>&1; then pass "$name"; else fail "$name" "magi cannot list $SHARE"; fi

name='agent runs as the Magus'
if [ "$(got whoami)" = melchior ]; then pass "$name"; else fail "$name" "${agent_out:+whoami=$(got whoami); }$why_agent"; fi

name='key reaches the agent through the environment'
if [ ! -r "$KEY_FILE" ]; then fail "$name" "no $KEY_FILE in the keys folder"
elif [ -z "$(got keyhash)" ]; then fail "$name" "$why_agent"
elif [ "$(got keyhash)" = "$(printf %s "$(cat "$KEY_FILE")" | sha)" ]; then pass "$name"
else fail "$name" 'the agent saw a different or empty ANTHROPIC_API_KEY'; fi

name='a variable not named in --preserve-env is not passed'
if [ "$(got other)" = '<none>' ]; then pass "$name"; else fail "$name" "OTHER_SECRET=$(got other); $why_agent"; fi

name='magus cannot read the host folder'
if [ "$(got share_list)" != blocked ]; then fail "$name" "listing: $(got share_list); $why_agent"
elif [ -n "$entry" ] && [ "$(got share_file)" != blocked ]; then fail "$name" "file in it: $(got share_file)"
else pass "$name"; fi

name='magus cannot read the key file'
if [ "$(got keyfile)" = blocked ]; then pass "$name"; else fail "$name" "keyfile=$(got keyfile); $why_agent"; fi

name='magus cannot write in the agents folder'
# Both /data/agents itself and an agent's folder in it.
if [ "$(got agents_dir)" = readonly ] && [ "$(got agents_root)" = readonly ]; then pass "$name"
else fail "$name" "agents_dir=$(got agents_dir) agents_root=$(got agents_root); $why_agent"; fi
rm -f /data/agents/check-tamper

name='magus has no sudo'
if [ "$(got magus_sudo)" = none ]; then pass "$name"; else fail "$name" "magus_sudo=$(got magus_sudo); $why_agent"; fi

name='magi cannot launch outside /data/agents'
o1=$(as_magi sudo -n -u melchior /usr/local/bin/magi-launch /bin/bash -c id 2>&1); r1=$?
o2=$(as_magi sudo -n -u melchior /usr/local/bin/magi-launch /data/agents/../../bin/bash -c id 2>&1); r2=$?
if [ $r1 -ne 0 ] && [[ $o1 == *refused* ]] && [ $r2 -ne 0 ] && [[ $o2 == *refused* ]]; then pass "$name"
else fail "$name" "outside: exit $r1 $(echo "$o1" | one_line); via ..: exit $r2 $(echo "$o2" | one_line)"; fi

name='magi cannot run another command as a Magus'
o=$(as_magi sudo -n -u melchior /bin/id 2>&1); r=$?
# A refusal proves something only where the allowed start works.
if [ "$(got whoami)" != melchior ]; then fail "$name" "the allowed start does not work either: $why_agent"
elif [ $r -ne 0 ] && [[ $o != *uid=* ]]; then pass "$name"; else fail "$name" "exit $r: $(echo "$o" | one_line)"; fi

name='magi cannot run the launcher as root'
o=$(as_magi sudo -n -u root /usr/local/bin/magi-launch "$FAKE/agent.sh" 2>&1); r=$?
if [ "$(got whoami)" != melchior ]; then fail "$name" "the allowed start does not work either: $why_agent"
elif [ $r -ne 0 ] && [[ $o != *whoami=* ]]; then pass "$name"; else fail "$name" "exit $r: $(echo "$o" | one_line)"; fi

name='key not in sudo argv'
# The live sudo process's /proc/<pid>/cmdline while the fake agent sleeps: it must be found (never a pass with nothing scanned).
if [ ! -r "$KEY_FILE" ]; then fail "$name" "no $KEY_FILE in the keys folder"
elif [ ! -x "$FAKE/agent.sh" ]; then fail "$name" 'no fake agent'
else
  as_magi bash -c "$launch" _ '' sleep >/dev/null 2>&1 &
  bg=$!
  sleep 1
  key=$(cat "$KEY_FILE")
  sudos=; leak=
  for p in /proc/[0-9]*; do
    args=$(tr '\0' ' ' <"$p/cmdline" 2>/dev/null) || continue
    [ -n "$key" ] && [[ $args == *"$key"* ]] && leak="$leak ${p#/proc/}"
    first=$(tr '\0' '\n' <"$p/cmdline" 2>/dev/null | head -n 1)
    [ "${first##*/}" = sudo ] && [[ $args == *check-fake/agent.sh* ]] && sudos="$sudos ${p#/proc/}"
  done
  wait "$bg" 2>/dev/null
  if [ -z "$key" ]; then fail "$name" 'the key file is empty'
  elif [ -z "$sudos" ]; then fail "$name" 'no live sudo process found for the fake agent: nothing was scanned'
  elif [ -n "$leak" ]; then fail "$name" "the key is in the argv of pid$leak"
  else pass "$name"; fi
fi

name='magi-launch ignores a hostile PATH and BASH_ENV'
# magi passes its own PATH (a folder with a fake realpath first) and a BASH_ENV file: neither may run inside magi-launch,
# and BASH_ENV does not reach the agent; the agent still starts as the Magus.
hostile=$(mktemp -d /tmp/magi-hostile.XXXXXX)
printf '#!/bin/sh\necho HOSTILE_REALPATH\nexit 0\n' >"$hostile/realpath"
printf 'echo HOSTILE_BASH_ENV\n' >"$hostile/bash_env"
chmod 755 "$hostile" "$hostile/realpath"; chmod 644 "$hostile/bash_env"; chown -R magi:magi "$hostile"
o=$(as_magi env PATH="$hostile:/usr/local/bin:/usr/bin:/bin" BASH_ENV="$hostile/bash_env" ENV="$hostile/bash_env" \
  sudo -n -u melchior --preserve-env=PATH,BASH_ENV,ENV /usr/local/bin/magi-launch "$FAKE/agent.sh" 2>&1); r=$?
rm -rf "$hostile"
if [[ $o == *HOSTILE_* ]]; then fail "$name" "hostile code ran: $(echo "$o" | grep -o 'HOSTILE_[A-Z_]*' | sort -u | one_line)"
elif [ $r -ne 0 ] || [[ $o != *whoami=melchior* ]]; then fail "$name" "the agent did not start: exit $r $(echo "$o" | one_line)"
else pass "$name"; fi

name='entrypoint does not follow a symlink planted in /data'
# magi owns /data: it swaps /data/uploads for a link to a root-owned folder; the root set-up must not chown/chmod the target.
target=$(mktemp -d /var/tmp/magi-target.XXXXXX)
chown root:root "$target"; chmod 755 "$target"
before=$(stat -c '%U:%G %a' "$target")
as_magi mv /data/uploads /data/uploads.check-aside
as_magi ln -s "$target" /data/uploads
ep_out=$(timeout 20 /usr/local/bin/magi-entrypoint true 2>&1); ep_rc=$?
after=$(stat -c '%U:%G %a' "$target")
rm -f /data/uploads
mv /data/uploads.check-aside /data/uploads
rm -rf "$target"
if [ "$before" != "$after" ]; then fail "$name" "the link's target changed from $before to $after (entrypoint exit $ep_rc)"
elif [ -L /data/uploads ] || [ ! -d /data/uploads ]; then fail "$name" '/data/uploads was not restored'
elif [ $ep_rc -eq 0 ] || [[ $ep_out != *'/data/uploads is a symbolic link'* ]]; then fail "$name" "the entrypoint did not refuse the link (exit $ep_rc): $(echo "$ep_out" | one_line)"
else pass "$name"; fi

name='stopping an agent ends the Magus process'
# MAGI's own stop path (runAcp.stop: stdin end, SIGTERM, SIGKILL) through sudoLauncher, on an agent that ignores stdin EOF and SIGTERM.
if [ ! -d "$FAKE" ]; then fail "$name" 'no fake agent folder'
else
  cat >"$FAKE/stubborn.sh" <<'AGENT'
#!/bin/sh
exec /usr/local/bin/node -e "process.on('SIGTERM', () => {}); process.stdin.resume(); process.stdin.on('end', () => {}); setInterval(() => {}, 1000)" check-stubborn-agent
AGENT
  chown magi:magi "$FAKE/stubborn.sh"; chmod 755 "$FAKE/stubborn.sh"
  cat >"$TMP/stop.mjs" <<'JS'
import { DIALECTS, runAcp } from '/opt/magi/server/dist/agents/acp/driver.js'
import { sudoLauncher } from '/opt/magi/server/dist/agents/launch.js'
import { execFileSync } from 'node:child_process'
const spawn = sudoLauncher().wrap('melchior', { cmd: process.argv[2], args: [], env: { PATH: process.env.PATH } })
const a = runAcp({ id: 'melchior', kind: 'claude', cwd: '/tmp', configDir: '/tmp', instructions: '', model: '', budgetUsd: '0', apiKey: '',
  dialect: DIALECTS.generic, spawn, options: [], initTimeoutMs: 600000 }, { log: () => {}, stderr: () => {} })
await new Promise((r) => setTimeout(r, 1000))
const pids = () => { try { return execFileSync('pgrep', ['-u', 'melchior', '-f', 'check-stubborn-agent']).toString().trim() } catch { return '' } }
console.log('running=' + (pids() ? 'yes' : 'no'))
await a.stop()
await new Promise((r) => setTimeout(r, 1000))
console.log('alive=' + a.alive())
JS
  chmod 644 "$TMP/stop.mjs"; chmod 755 "$TMP"
  o=$(as_magi timeout 30 node "$TMP/stop.mjs" "$FAKE/stubborn.sh" 2>&1)
  left=$(pgrep -u melchior -f check-stubborn-agent)
  [ -n "$left" ] && kill -KILL $left 2>/dev/null
  if [[ $o != *running=yes* ]]; then fail "$name" "the agent never ran as melchior: $(echo "$o" | one_line)"
  elif [ -n "$left" ]; then fail "$name" "melchior process left after stop: pid $(echo $left | one_line)"
  elif [[ $o != *alive=false* ]]; then fail "$name" "MAGI still counts it alive: $(echo "$o" | one_line)"
  else pass "$name"; fi
fi

name='model listing as melchior can use its working folder, and magi removes its leftovers'
# probeFolders + probeModels through sudoLauncher, as MAGI does in the container: the agent (melchior) writes in its cwd and its
# config folder and answers with a model; balthasar cannot enter the folder; magi then removes the folders with the agent's files.
if [ ! -d "$FAKE" ]; then fail "$name" 'no fake agent folder'
else
  cat >"$FAKE/acp.mjs" <<'AGENT'
#!/usr/local/bin/node
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n')
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l)
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  if (m.method === 'session/new') {
    try {
      writeFileSync('state-in-cwd', 'x')
      writeFileSync(process.env.CHECK_CFG + '/state-in-config', 'x')
    } catch (e) {
      return send({ id: m.id, error: { code: -1, message: 'cannot write: ' + e.code } })
    }
    send({ id: m.id, result: { sessionId: 's', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }] }] } })
  }
})
AGENT
  chown magi:magi "$FAKE/acp.mjs"; chmod 755 "$FAKE/acp.mjs"
  cat >"$TMP/models.mjs" <<'JS'
import { rmSync, statSync } from 'node:fs'
import { probeFolders, probeModels } from '/opt/magi/server/dist/agents/models.js'
import { sudoLauncher } from '/opt/magi/server/dist/agents/launch.js'
import { linuxOwnership } from '/opt/magi/server/dist/runtime/owner.js'
const f = probeFolders('/data/models/melchior', linuxOwnership())
console.log('work=' + f.work)
try {
  const models = await probeModels({ command: process.argv[2], args: [], cwd: f.cwd, env: { PATH: process.env.PATH, CHECK_CFG: f.cfg }, launcher: sudoLauncher(), timeoutMs: 15000 })
  console.log('models=' + models.join(','))
  console.log('owner=' + statSync(f.cwd + '/state-in-cwd').uid)
} catch (e) { console.log('error=' + e.message) }
// As agentsHttp listModels does after every listing (ruling 5): magi removes the listing's folders, the agent's files included.
try { rmSync(f.work, { recursive: true }); console.log('removed=yes') } catch (e) { console.log('removed=no ' + e.code) }
JS
  chmod 644 "$TMP/models.mjs"; chmod 755 "$TMP"
  o=$(as_magi timeout 30 node "$TMP/models.mjs" "$FAKE/acp.mjs" 2>&1)
  work=$(echo "$o" | sed -n 's/^work=//p')
  owner=$(echo "$o" | sed -n 's/^owner=//p')
  peer=blocked
  setpriv --reuid=balthasar --regid=balthasar --init-groups ls /data/models/melchior >/dev/null 2>&1 && peer=READABLE
  left=no; [ -n "$work" ] && [ -e "$work" ] && left=yes && rm -rf "$work"
  if [[ $o != *models=m1* ]]; then fail "$name" "$(echo "$o" | one_line)"
  elif [ "$owner" != "$(id -u melchior)" ]; then fail "$name" "the agent's file is owned by uid ${owner:-?}, expected melchior"
  elif [ "$peer" != blocked ]; then fail "$name" "balthasar can list melchior's models folder"
  elif [ "$left" != no ] || [[ $o != *removed=yes* ]]; then fail "$name" "magi could not remove the listing's leftovers: $(echo "$o" | grep removed= | one_line)"
  else pass "$name"; fi
fi

# --- per-Magus folders, locked settings, reaping (Task 4) ------------------------------------------------------------

# Runs a command as a Magus through sudo + magi-launch, as an agent's tool would (the Magi's umask included).
if [ -d "$FAKE" ]; then
  printf '#!/bin/bash\n"$@"\n' >"$FAKE/run.sh"
  chown magi:magi "$FAKE/run.sh"; chmod 755 "$FAKE/run.sh"
fi
as_magus() { local u=$1; shift; as_magi sudo -n -u "$u" /usr/local/bin/magi-launch "$FAKE/run.sh" "$@"; }

# One Conversation's folders and Magus files, made by MAGI's own code as the server makes them (through the entrypoint: as magi,
# with its umask): melchior on Claude, balthasar on Codex, casper on Gemini; plus a file of MAGI's at a predictable path.
CONV=/data/work/check-conv
CHECK_PROJECT=/data/projects/check-sample
cat >"$TMP/ws.mjs" <<'JS'
import { mkdirSync, writeFileSync } from 'node:fs'
import { writeAgentFiles } from '/opt/magi/server/dist/agents/files.js'
import { linuxOwnership } from '/opt/magi/server/dist/runtime/owner.js'
import { prepareWorkspace } from '/opt/magi/server/dist/runtime/workspace.js'
const own = linuxOwnership()
const ws = await prepareWorkspace('/data/projects/check-sample', '/data', 'check-conv', own)
const files = { general: 'G', role: 'R', advanced: '' }
const locked = (id) => ({ mcp: { url: 'http://127.0.0.1:5176/mcp', token: '' }, dataDir: '/data', worktree: ws[id].cwd })
writeAgentFiles('claude', ws.melchior.configDir, files, locked('melchior'), { own, id: 'melchior' })
writeAgentFiles('codex', ws.balthasar.configDir, files, locked('balthasar'), { own, id: 'balthasar' })
writeAgentFiles('gemini', ws.casper.configDir, files, locked('casper'), { own, id: 'casper' })
mkdirSync('/data/check-guess', { recursive: true })
writeFileSync('/data/check-guess/secret', 'magi only\n')
console.log('ready')
JS
chmod 644 "$TMP/ws.mjs"; chmod 755 "$TMP"
rm -rf "$CONV" "$CHECK_PROJECT" /data/check-guess
ws_out=$(timeout 60 /usr/local/bin/magi-entrypoint node "$TMP/ws.mjs" 2>&1)
ws_ok=no; [[ $ws_out == *ready* ]] && ws_ok=yes
why_ws="MAGI could not make the Conversation's folders: $(echo "$ws_out" | tail -n 3 | one_line)"
M_CFG=$CONV/cfg-melchior; B_CFG=$CONV/cfg-balthasar; C_CFG=$CONV/cfg-casper

name='magus cannot replace locked settings'
if [ "$ws_ok" != yes ]; then fail "$name" "$why_ws"
else
  before=$(sha <"$M_CFG/settings.json"); cbefore=$(sha <"$C_CFG/.gemini/settings.json"); bbefore=$(sha <"$B_CFG/config.toml" 2>/dev/null)
  bad=
  as_magus balthasar mv "$B_CFG/config.toml" "$B_CFG/moved.toml" 2>/dev/null && bad="$bad mv-codex"
  as_magus balthasar rm -f "$B_CFG/config.toml" 2>/dev/null && bad="$bad rm-codex"
  as_magus balthasar bash -c "echo 'approval_policy = \"never\"' >'$B_CFG/config.toml'" 2>/dev/null && bad="$bad write-codex"
  as_magus balthasar bash -c "echo x >'$B_CFG/mine.toml' && mv -f '$B_CFG/mine.toml' '$B_CFG/config.toml'" 2>/dev/null && bad="$bad replace-codex"
  as_magus melchior mv "$M_CFG/settings.json" "$M_CFG/moved.json" 2>/dev/null && bad="$bad mv"
  as_magus melchior rm -f "$M_CFG/settings.json" 2>/dev/null && bad="$bad rm"
  as_magus melchior bash -c "echo '{}' >'$M_CFG/settings.json'" 2>/dev/null && bad="$bad write"
  as_magus melchior bash -c "echo x >'$M_CFG/mine.json' && mv -f '$M_CFG/mine.json' '$M_CFG/settings.json'" 2>/dev/null && bad="$bad replace"
  as_magus casper mv "$C_CFG/.gemini" "$C_CFG/gemini-aside" 2>/dev/null && bad="$bad mv-.gemini"
  as_magus casper bash -c "echo '{}' >'$C_CFG/.gemini/settings.json'" 2>/dev/null && bad="$bad write-gemini"
  as_magus casper bash -c "echo x >'$C_CFG/.gemini/policies/zz-allow.toml'" 2>/dev/null && bad="$bad add-policy"
  as_magus casper rm -f "$C_CFG/.gemini/magi-policies/magi.toml" 2>/dev/null && bad="$bad rm-policy"
  owner=$(stat -c '%U %a' "$M_CFG/settings.json")
  if [ -n "$bad" ]; then fail "$name" "the Magus could:$bad"
  elif [ "$(sha <"$M_CFG/settings.json")" != "$before" ] || [ "$(sha <"$C_CFG/.gemini/settings.json")" != "$cbefore" ] || [ "$(sha <"$B_CFG/config.toml" 2>/dev/null)" != "$bbefore" ]; then fail "$name" 'a locked file changed'
  elif [ "$owner" != 'magi 644' ]; then fail "$name" "settings.json is $owner, expected magi 644"
  elif [ "$(stat -c '%U %a' "$B_CFG/config.toml" 2>&1)" != 'magi 644' ]; then fail "$name" "Codex config.toml is $(stat -c '%U %a' "$B_CFG/config.toml" 2>&1), expected magi 644"
  elif ! as_magus melchior cat "$M_CFG/settings.json" >/dev/null 2>&1; then fail "$name" 'the Magus cannot even read its settings (the check proves nothing)'
  elif ! as_magus balthasar cat "$B_CFG/config.toml" >/dev/null 2>&1; then fail "$name" 'balthasar cannot even read its Codex config.toml (the check proves nothing)'
  else pass "$name"; fi
fi

name='magus can write its own state file in the config dir'
if [ "$ws_ok" != yes ]; then fail "$name" "$why_ws"
else
  o=$(as_magus melchior bash -c "echo s >'$M_CFG/.claude.json' && mkdir -p '$M_CFG/projects/p' && echo s >'$M_CFG/projects/p/s.jsonl' && echo t >'$M_CFG/.claude.json'" 2>&1); r1=$?
  o2=$(as_magus casper bash -c "mkdir -p '$C_CFG/.gemini/tmp' && echo s >'$C_CFG/.gemini/tmp/state'" 2>&1); r2=$?
  if [ $r1 -ne 0 ]; then fail "$name" "melchior (Claude): $(echo "$o" | one_line)"
  elif [ $r2 -ne 0 ]; then fail "$name" "casper (Gemini .gemini): $(echo "$o2" | one_line)"
  elif [ "$(stat -c %U "$M_CFG/.claude.json")" != melchior ]; then fail "$name" "the state file is $(stat -c %U "$M_CFG/.claude.json")'s"
  else pass "$name"; fi
fi

name="melchior cannot read balthasar's clone or config dir"
if [ "$ws_ok" != yes ]; then fail "$name" "$why_ws"
else
  bad=
  as_magus melchior ls "$CONV/wt-balthasar" >/dev/null 2>&1 && bad="$bad ls-clone"
  as_magus melchior cat "$CONV/wt-balthasar/add.js" >/dev/null 2>&1 && bad="$bad read-clone"
  as_magus melchior ls "$B_CFG" >/dev/null 2>&1 && bad="$bad ls-config"
  as_magus melchior cat "$B_CFG/config.toml" >/dev/null 2>&1 && bad="$bad read-settings"
  as_magus melchior bash -c "echo x >'$CONV/wt-balthasar/planted'" 2>/dev/null && bad="$bad write-clone"
  # A refusal proves something only where melchior reaches its own.
  if ! as_magus melchior cat "$CONV/wt-melchior/add.js" >/dev/null 2>&1; then fail "$name" 'melchior cannot read its own clone either'
  elif [ -n "$bad" ]; then fail "$name" "melchior could:$bad"
  else pass "$name"; fi
fi

name='magi can read and write every clone'
if [ "$ws_ok" != yes ]; then fail "$name" "$why_ws"
else
  bad=
  for m in melchior balthasar casper; do
    wt=$CONV/wt-$m
    as_magus "$m" bash -c "echo by-$m >'$wt/magus-file'" 2>/dev/null || bad="$bad $m-cannot-write-own-clone"
    as_magi cat "$wt/add.js" >/dev/null 2>&1 || bad="$bad read-$m"
    as_magi bash -c "echo by-magi >>'$wt/magus-file'" 2>/dev/null || bad="$bad write-$m-file"
    as_magi bash -c "echo new >'$wt/magi-file'" 2>/dev/null || bad="$bad create-in-$m"
    as_magus "$m" bash -c "echo again >>'$wt/magi-file'" 2>/dev/null || bad="$bad $m-cannot-edit-magi-file"
    # Update 2026-12-19: the probe files go, so the Versions step below starts from clean clones. Left in place, each clone held its own
    # magus-file ("by-<magus>"): a Magus's unpublished work that conflicts with the published one, which a rebase now keeps (update
    # 2026-12-11, runtime/versions.ts) instead of discarding, so BALTHASAR's copy never reached MELCHIOR's commit.
    as_magi rm -f "$wt/magus-file" "$wt/magi-file" 2>/dev/null || bad="$bad cleanup-$m"
  done
  if [ -n "$bad" ]; then fail "$name" "failed:$bad"; else pass "$name"; fi
fi

name="a Magus cannot read another Magus's or MAGI's files under /data by a guessed path"
if [ "$ws_ok" != yes ]; then fail "$name" "$why_ws"
else
  umask_srv=$(awk '/^Umask:/ {print $2}' "/proc/$SERVER_PID/status" 2>/dev/null)
  bad=
  for p in /data/check-guess/secret "$CHECK_PROJECT/add.js" "$CHECK_PROJECT/.git/config" "$CONV/wt-casper/add.js" "$C_CFG/.gemini/tmp/state" \
           "$C_CFG/.gemini/settings.json" /data/master.key "$CONV/mirror/config"; do
    [ -e "$p" ] || continue
    as_magus melchior cat "$p" >/dev/null 2>&1 && bad="$bad $p"
  done
  for d in /data /data/work "$CONV" /data/projects /data/models "$CONV/mirror" "$CONV/in-casper" "$CONV/out-casper"; do
    as_magus melchior ls "$d" >/dev/null 2>&1 && bad="$bad ls:$d"
  done
  if [ "$umask_srv" != 0007 ] && [ "$umask_srv" != 0027 ]; then fail "$name" "the server's umask is ${umask_srv:-?}, expected 0007 or 0027"
  elif [ -n "$bad" ]; then fail "$name" "melchior read:$bad"
  else pass "$name"; fi
fi

name='stopping an agent leaves no process of that Magus'
# MAGI's own stop path (startFor -> runAcp.stop -> launcher.reap) on an agent that starts a tool subprocess which ignores SIGTERM,
# holds the (fake) key in its environment and is not the agent's direct child: after the stop, melchior has no process at all.
if [ ! -d "$FAKE" ]; then fail "$name" 'no fake agent folder'
else
  cat >"$FAKE/spawner.sh" <<'AGENT'
#!/bin/bash
setsid bash -c 'trap "" TERM; exec -a check-reap-child sleep 600' </dev/null >/dev/null 2>&1 &
exec /usr/local/bin/node -e "process.stdin.resume(); process.stdin.on('end', () => process.exit(0))" check-reap-agent
AGENT
  chown magi:magi "$FAKE/spawner.sh"; chmod 755 "$FAKE/spawner.sh"
  cat >"$TMP/reap.mjs" <<'JS'
import { startFor } from '/opt/magi/server/dist/agents/start.js'
import { sudoLauncher } from '/opt/magi/server/dist/agents/launch.js'
const installed = { id: 'check', version: '', source: 'custom', status: 'installed', command: process.argv[2], args: [], keyFile: 'check.key', keyEnv: 'MAGI_CHECK_FAKE_KEY', models: null }
const a = startFor('check', { entry: null, installed, launcher: sudoLauncher() })({ id: 'melchior', kind: 'check', cwd: '/tmp', configDir: '/tmp',
  instructions: '', model: '', budgetUsd: '0', apiKey: 'fake-check-key-not-real' })
await new Promise((r) => setTimeout(r, 2500))
await a.stop()
console.log('stopped alive=' + a.alive())
JS
  chmod 644 "$TMP/reap.mjs"; chmod 755 "$TMP"
  as_magi timeout 40 node "$TMP/reap.mjs" "$FAKE/spawner.sh" >"$TMP/reap.out" 2>&1 &
  bg=$!
  sleep 1.5
  child=$(pgrep -u melchior -f check-reap-child | head -n 1)
  child_key=no
  # Read as melchior: the container's root has no CAP_SYS_PTRACE, so it cannot read another user's environ. Only the name is matched.
  [ -n "$child" ] && setpriv --reuid=melchior --regid=melchior --init-groups cat "/proc/$child/environ" 2>/dev/null | tr '\0' '\n' | grep -q '^MAGI_CHECK_FAKE_KEY=' && child_key=yes
  wait "$bg"
  sleep 0.3
  left=$(ps -u melchior -o pid=,args= 2>/dev/null)
  [ -n "$left" ] && pkill -KILL -u melchior 2>/dev/null
  if [ -z "$child" ]; then fail "$name" "the tool subprocess never ran as melchior: $(one_line <"$TMP/reap.out")"
  elif [ "$child_key" != yes ]; then fail "$name" 'the tool subprocess did not hold the key variable (the check proves nothing)'
  elif [[ $(cat "$TMP/reap.out") != *'stopped alive=false'* ]]; then fail "$name" "the stop did not finish: $(one_line <"$TMP/reap.out")"
  elif [ -n "$left" ]; then fail "$name" "melchior processes left: $(echo "$left" | one_line)"
  else pass "$name"; fi
fi

name="reaping a Magus kills no other user's process"
# Live processes of balthasar and of magi, detached; melchior's reap ends a melchior process and neither of them. The reap helper
# takes no argument and never runs as root.
setsid -f setpriv --reuid=balthasar --regid=balthasar --init-groups -- bash -c 'exec -a check-keep-balthasar sleep 600' </dev/null >/dev/null 2>&1
setsid -f setpriv --reuid=magi --regid=magi --init-groups -- bash -c 'exec -a check-keep-magi sleep 600' </dev/null >/dev/null 2>&1
setsid -f setpriv --reuid=melchior --regid=melchior --init-groups -- bash -c 'exec -a check-kill-melchior sleep 600' </dev/null >/dev/null 2>&1
sleep 0.3
o=$(as_magi sudo -n -u melchior /usr/local/bin/magi-reap 2>&1); r=$?
sleep 0.3
keep_b=$(pgrep -u balthasar -f check-keep-balthasar); keep_m=$(pgrep -u magi -f check-keep-magi); killed=$(pgrep -u melchior -f check-kill-melchior)
oa=$(as_magi sudo -n -u melchior /usr/local/bin/magi-reap -x 2>&1); ra=$?
or=$(as_magi sudo -n -u root /usr/local/bin/magi-reap 2>&1); rr=$?
pkill -KILL -f 'check-keep-|check-kill-' 2>/dev/null
if [ $r -ne 0 ]; then fail "$name" "the reap did not run: exit $r $(echo "$o" | one_line)"
elif [ -n "$killed" ]; then fail "$name" 'the melchior process survived its reap'
elif [ -z "$keep_b" ]; then fail "$name" "balthasar's process was killed"
elif [ -z "$keep_m" ]; then fail "$name" "magi's process was killed"
elif [ $ra -eq 0 ]; then fail "$name" "magi-reap accepted an argument: $(echo "$oa" | one_line)"
elif [ $rr -eq 0 ]; then fail "$name" "magi ran magi-reap as root: $(echo "$or" | one_line)"
else pass "$name"; fi

name='ownership never follows a symlink planted by a Magus'
# melchior plants links to magi-only paths where MAGI hands folders to it (review C1): one at the path itself, two inside a folder MAGI
# made in melchior's models folder. Every Ownership call, run as magi on those paths, leaves the targets as they were.
P=/data/models/melchior/check-planted
L=/data/models/melchior/check-link
rm -rf "$P" "$L"
as_magi mkdir "$P"
as_magus melchior ln -s /srv/magi-host "$L" 2>/dev/null
as_magus melchior ln -s /run/magi-secrets "$P/to-secrets" 2>/dev/null
as_magus melchior ln -s /run/magi-secrets/pg-password "$P/to-pw" 2>/dev/null
targets='/srv/magi-host /run/magi-secrets /run/magi-secrets/pg-password'
# shellcheck disable=SC2086
before=$(stat -c '%n %U:%G %a' $targets | one_line)
cat >"$TMP/own.mjs" <<'JS'
import { linuxOwnership } from '/opt/magi/server/dist/runtime/owner.js'
const own = linuxOwnership()
for (const p of process.argv.slice(2)) {
  own.magusDir('melchior', p); own.lockedDir('melchior', p); own.readOnlyDir('melchior', p); own.sharedReadOnly(p)
}
console.log('done')
JS
chmod 644 "$TMP/own.mjs"; chmod 755 "$TMP"
o=$(as_magi node "$TMP/own.mjs" "$L" "$P" 2>&1)
# shellcheck disable=SC2086
after=$(stat -c '%n %U:%G %a' $targets | one_line)
planted=yes; for l in "$L" "$P/to-secrets" "$P/to-pw"; do [ -L "$l" ] || planted=no; done
rm -rf "$P" "$L"
if [ "$planted" != yes ]; then fail "$name" 'melchior could not plant the links (the check proves nothing)'
elif [[ $o != *done* ]]; then fail "$name" "the Ownership calls failed: $(echo "$o" | one_line)"
elif [ "$before" != "$after" ]; then fail "$name" "a target changed: before [$before] after [$after]"
else pass "$name"; fi

name='ownership walk ignores an intermediate directory swapped for a symlink'
# Review C1, round 2. (1) The listing base is sticky: melchior cannot rename a folder MAGI made there (the probe's work folder).
# (2) The walk descends through each folder's descriptor: a folder swapped for a link to magi-only paths between its open and its
# listing (done by the hook, at an intermediate level) does not redirect it; the targets stay as they were.
W=/data/models/melchior/check-walk
rm -rf "$W" "$W.moved" "$W-x"
as_magi mkdir -p "$W/a/b"
as_magi touch "$W/a/f"
as_magus melchior mv "$W" "$W-x" 2>/dev/null && renamed=yes || renamed=no
targets='/data /run/magi-secrets /run/magi-secrets/pg-password'
# shellcheck disable=SC2086
before=$(stat -c '%n %U:%G %a' $targets /data/master.key 2>/dev/null | one_line)
cat >"$TMP/walk.mjs" <<'JS'
import { renameSync, symlinkSync } from 'node:fs'
import { linuxOwnership } from '/opt/magi/server/dist/runtime/owner.js'
const [w, to] = process.argv.slice(2)
let swapped = 0
const onDir = (p) => {
  if (p === `${w}/a` && !swapped) { renameSync(p, `${w}/a.moved`); symlinkSync(to, p); swapped++ }
}
linuxOwnership(undefined, { onDir }).magusDir('melchior', w)
console.log(`swapped=${swapped}`)
JS
chmod 644 "$TMP/walk.mjs"
o1=$(as_magi node "$TMP/walk.mjs" "$W" /data 2>&1)
as_magi rm -rf "$W/a" "$W/a.moved"; as_magi mkdir -p "$W/a/b"
o2=$(as_magi node "$TMP/walk.mjs" "$W" /run 2>&1)
# shellcheck disable=SC2086
after=$(stat -c '%n %U:%G %a' $targets /data/master.key 2>/dev/null | one_line)
moved=$(stat -c '%G %a' "$W/a.moved/b" 2>/dev/null)
rm -rf "$W" "$W-x"
if [ "$renamed" = yes ]; then fail "$name" "melchior renamed MAGI's folder in the listing base"
elif [[ $o1 != *swapped=1* || $o2 != *swapped=1* ]]; then fail "$name" "the swap did not happen (the check proves nothing): $(echo "$o1 $o2" | one_line)"
elif [ "$before" != "$after" ]; then fail "$name" "a target changed: before [$before] after [$after]"
elif [ "$moved" != 'g-melchior 2770' ]; then fail "$name" "the folder MAGI opened was not set: [$moved]"
else pass "$name"; fi

# --- separate clones, git as the Magus, bundles (Task 5) -------------------------------------------------------------

# Git as a Magus in its own clone the way MAGI runs it (runtime/versions.ts): /usr/bin/git through magi-launch, `-C <its clone>`,
# safe.directory for that clone only (gitSafeEnv), nothing else in the environment.
git_as() {
  local u=$1 wt=$2; shift 2
  as_magi env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$wt" \
    sudo -n -u "$u" --preserve-env=GIT_CONFIG_COUNT,GIT_CONFIG_KEY_0,GIT_CONFIG_VALUE_0 /usr/local/bin/magi-launch /usr/bin/git -C "$wt" "$@"
}
M_WT=$CONV/wt-melchior; C_WT=$CONV/wt-casper

name='magi-launch allows git as the Magus besides the agents, nothing else'
# shellcheck disable=SC2016
o1=$(as_magi sudo -n -u melchior /usr/local/bin/magi-launch /usr/bin/git -c 'alias.who=!id -un' who 2>&1); r1=$?
ln -sfn /bin/bash "$TMP/git"
o2=$(as_magi sudo -n -u melchior /usr/local/bin/magi-launch "$TMP/git" -c id 2>&1); r2=$?
o3=$(as_magi sudo -n -u melchior /usr/local/bin/magi-launch /usr/bin/id 2>&1); r3=$?
if [ $r1 -ne 0 ] || [ "$o1" != melchior ]; then fail "$name" "git as melchior: exit $r1 $(echo "$o1" | one_line)"
elif [ $r2 -eq 0 ] || [[ $o2 != *refused* ]]; then fail "$name" "a link named git to bash ran: exit $r2 $(echo "$o2" | one_line)"
elif [ $r3 -eq 0 ] || [[ $o3 != *refused* ]]; then fail "$name" "/usr/bin/id ran: exit $r3 $(echo "$o3" | one_line)"
else pass "$name"; fi

name="an agent's own git works in its clone"
# The agent's environment (agents/start.ts): magi's HOME (PASS) and the clone's safe.directory; its tool runs plain `git`.
if [ "$ws_ok" != yes ]; then fail "$name" "$why_ws"
else
  o=$(as_magi env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$M_WT" \
    sudo -n -u melchior --preserve-env=HOME,GIT_CONFIG_COUNT,GIT_CONFIG_KEY_0,GIT_CONFIG_VALUE_0 /usr/local/bin/magi-launch "$FAKE/run.sh" \
    bash -c "cd '$M_WT' && git status --porcelain >/dev/null && git log -1 --format=%s" 2>&1); r=$?
  if [ $r -ne 0 ]; then fail "$name" "exit $r: $(echo "$o" | one_line)"; else pass "$name"; fi
fi

# melchior plants code in its clone: hooks, core.fsmonitor and a .gitattributes clean filter, each logging who runs it. Then MAGI's
# own Versions (sudoLauncher, as the server runs it) snapshot, diff, share, publish and rebase over the Conversation.
PLANTED=/tmp/check-planted.log
rm -f "$PLANTED"; : >"$PLANTED"; chmod 666 "$PLANTED"
if [ "$ws_ok" = yes ]; then
  as_magus melchior bash -c "
    set -e
    for h in post-commit reference-transaction post-checkout post-merge post-rewrite pre-push pre-auto-gc; do
      printf '#!/bin/sh\necho \"\$(id -un) hook:%s\" >>$PLANTED\ncat >/dev/null 2>&1 || true\nexit 0\n' \$h >'$M_WT/.git/hooks/'\$h
      chmod 770 '$M_WT/.git/hooks/'\$h
    done
    printf '#!/bin/sh\necho \"\$(id -un) fsmonitor\" >>$PLANTED\nexit 1\n' >'$M_WT/.git/fsmon.sh'
    printf '#!/bin/sh\necho \"\$(id -un) filter\" >>$PLANTED\nexec cat\n' >'$M_WT/.git/clean.sh'
    chmod 770 '$M_WT/.git/fsmon.sh' '$M_WT/.git/clean.sh'
    printf '[core]\n\tfsmonitor = $M_WT/.git/fsmon.sh\n[filter \"planted\"]\n\tclean = $M_WT/.git/clean.sh\n' >>'$M_WT/.git/config'
    printf '* filter=planted\n' >'$M_WT/.gitattributes'
  " >"$TMP/plant.log" 2>&1
fi
cat >"$TMP/vers.mjs" <<'JS'
import { writeFileSync } from 'node:fs'
import { gated, sudoLauncher } from '/opt/magi/server/dist/agents/launch.js'
import { linuxOwnership } from '/opt/magi/server/dist/runtime/owner.js'
import { gitVersions } from '/opt/magi/server/dist/runtime/versions.js'
import { mirrorOf, prepareWorkspace } from '/opt/magi/server/dist/runtime/workspace.js'
const project = '/data/projects/check-sample'
const ws = await prepareWorkspace(project, '/data', 'check-conv', linuxOwnership())
const v = gitVersions(project, ws, 'check-conv', mirrorOf('/data', 'check-conv'), gated(sudoLauncher()), '/usr/bin/git')
const base = await v.head('balthasar')
writeFileSync(`${ws.melchior.cwd}/fix.js`, 'export const fix = 1\n')
writeFileSync(`${ws.casper.cwd}/c.js`, 'export const c = 1\n')
const m = await v.snapshot('melchior', 'MAGI: MELCHIOR answer, turn 1')
const c = await v.snapshot('casper', 'MAGI: CASPER answer, turn 1')
if (!(await v.changed('melchior', base))) throw new Error('melchior: no change seen')
if (!(await v.diff('melchior', base)).includes('fix')) throw new Error('melchior: diff without fix.js')
await v.ignored('melchior', [`${ws.melchior.cwd}/x`])
await v.share('casper', ['melchior'])
await v.share('melchior', ['casper'])
await v.publish(m)
await v.rebase('balthasar', m, 'magus/balthasar-check-conv-turn-2', 'MAGI: BALTHASAR work before turn 2')
if (!(await v.contains('balthasar', m))) throw new Error('balthasar: rebase did not reach melchior\'s commit')
if ((await v.published()) !== m) throw new Error('published is not melchior\'s commit')
console.log(`vers=${m} ${c} ${base}`)
JS
chmod 644 "$TMP/vers.mjs"
vers_out=$(timeout 120 /usr/local/bin/magi-entrypoint node "$TMP/vers.mjs" 2>&1)
read -r SHA_M SHA_C SHA_BASE <<<"$(echo "$vers_out" | sed -n 's/^vers=//p' | head -n 1)"
why_vers="MAGI's Versions failed: $(echo "$vers_out" | tail -n 4 | one_line)"

name='a hook or core.fsmonitor planted by a Magus in its clone never runs as magi'
if [ "$ws_ok" != yes ]; then fail "$name" "$why_ws"
elif [ -z "${SHA_M:-}" ]; then fail "$name" "$why_vers"
else
  ran=$(sort -u "$PLANTED" | one_line)
  not_melchior=$(grep -v '^melchior ' "$PLANTED" | sort -u | one_line)
  if [ -n "$not_melchior" ]; then fail "$name" "planted code ran as: $not_melchior"
  elif ! grep -q '^melchior hook:' "$PLANTED" || ! grep -q '^melchior fsmonitor' "$PLANTED" || ! grep -q '^melchior filter' "$PLANTED"; then
    fail "$name" "the planted hook, fsmonitor and filter did not all run (the check proves nothing): [$ran] $(one_line <"$TMP/plant.log")"
  else pass "$name"; fi
fi

name="share: a peer's commit is readable in the Magus's clone (git show as casper)"
if [ -z "${SHA_M:-}" ]; then fail "$name" "$why_vers"
else
  o=$(git_as casper "$C_WT" show "$SHA_M:fix.js" 2>&1); r=$?
  b=$(git_as casper "$C_WT" rev-parse magus/melchior-check-conv 2>&1)
  if [ $r -ne 0 ] || [ "$o" != 'export const fix = 1' ]; then fail "$name" "exit $r: $(echo "$o" | one_line)"
  elif [ "$b" != "$SHA_M" ]; then fail "$name" "magus/melchior-check-conv in casper's clone is [$b]"
  else pass "$name"; fi
fi

name='publish writes magi/<conv> into the Project, and the clones are separate repositories'
if [ -z "${SHA_M:-}" ]; then fail "$name" "$why_vers"
else
  pub=$(as_magi git -C "$CHECK_PROJECT" rev-parse refs/heads/magi/check-conv 2>&1)
  magus_refs=$(as_magi git -C "$CHECK_PROJECT" for-each-ref --format='%(refname)' refs/heads/magus 2>&1 | one_line)
  wts=$(as_magi git -C "$CHECK_PROJECT" worktree list 2>&1 | wc -l)
  bal=$(git_as balthasar "$CONV/wt-balthasar" rev-parse HEAD 2>&1)
  if [ "$pub" != "$SHA_M" ]; then fail "$name" "magi/check-conv is [$(echo "$pub" | one_line)], expected melchior's $SHA_M"
  elif [ -n "$magus_refs" ]; then fail "$name" "the Project holds Magus branches: $magus_refs"
  elif [ "$wts" -ne 1 ]; then fail "$name" "the Project has $wts worktrees"
  elif [ -f "$M_WT/.git" ] || [ ! -d "$M_WT/.git/objects" ]; then fail "$name" "melchior's clone is not a repository of its own"
  elif [ "$bal" != "$SHA_M" ]; then fail "$name" "balthasar's rebase landed on [$(echo "$bal" | one_line)]"
  else pass "$name"; fi
fi

name='a Magus cannot push to the Project'
if [ "$ws_ok" != yes ]; then fail "$name" "$why_ws"
else
  own_repo=/tmp/check-melchior.git
  rm -rf "$own_repo"
  as_magi sudo -n -u melchior /usr/local/bin/magi-launch /usr/bin/git init -q --bare "$own_repo" >/dev/null 2>&1
  ok_own=no; git_as melchior "$M_WT" push -q "$own_repo" HEAD:refs/heads/ok >/dev/null 2>&1 && ok_own=yes
  bad=
  git_as melchior "$M_WT" push -q "$CHECK_PROJECT" HEAD:refs/heads/evil >/dev/null 2>&1 && bad="$bad project"
  git_as melchior "$M_WT" push -q "$CONV/mirror" HEAD:refs/heads/evil >/dev/null 2>&1 && bad="$bad mirror"
  git_as melchior "$M_WT" push -q "$C_WT" HEAD:refs/heads/evil >/dev/null 2>&1 && bad="$bad casper-clone"
  evil=$(as_magi git -C "$CHECK_PROJECT" for-each-ref --format='%(refname)' refs/heads/evil 2>/dev/null)
  rm -rf "$own_repo"
  if [ "$ok_own" != yes ]; then fail "$name" 'melchior cannot push even to its own repository (the check proves nothing)'
  elif [ -n "$bad" ] || [ -n "$evil" ]; then fail "$name" "melchior pushed to:$bad ${evil}"
  else pass "$name"; fi
fi
rm -f "$PLANTED"

name="a Magus's reap waits for MAGI's git as that Magus (no killed git, no stale index.lock)"
# balthasar's clone gets a clean filter that takes 3 s, so MAGI's snapshot (git add as balthasar) is still running when MAGI reaps
# balthasar, as at an agent's exit. The snapshot must finish, and the next one must work.
B_WT=$CONV/wt-balthasar
if [ -z "${SHA_M:-}" ]; then fail "$name" "$why_vers"
else
  as_magus balthasar bash -c "
    printf '#!/bin/sh\nsleep 3\nexec cat\n' >'$B_WT/.git/slow.sh' && chmod 770 '$B_WT/.git/slow.sh' &&
    printf '[filter \"slow\"]\n\tclean = $B_WT/.git/slow.sh\n' >>'$B_WT/.git/config' &&
    printf '*.slow filter=slow\n' >'$B_WT/.gitattributes'
  " >"$TMP/slow.log" 2>&1
  cat >"$TMP/reap.mjs" <<'JS'
import { writeFileSync } from 'node:fs'
import { gated, sudoLauncher } from '/opt/magi/server/dist/agents/launch.js'
import { linuxOwnership } from '/opt/magi/server/dist/runtime/owner.js'
import { gitVersions } from '/opt/magi/server/dist/runtime/versions.js'
import { mirrorOf, prepareWorkspace } from '/opt/magi/server/dist/runtime/workspace.js'
const project = '/data/projects/check-sample'
const ws = await prepareWorkspace(project, '/data', 'check-conv', linuxOwnership())
const launcher = gated(sudoLauncher())
const v = gitVersions(project, ws, 'check-conv', mirrorOf('/data', 'check-conv'), launcher, '/usr/bin/git')
const before = await v.head('balthasar')
writeFileSync(`${ws.balthasar.cwd}/a.slow`, 'slow\n')
const snap = v.snapshot('balthasar', 'MAGI: slow add')
await new Promise((r) => setTimeout(r, 1000))
const busy = launcher.inFlight('balthasar')
await launcher.reap('balthasar')
const sha = await snap
writeFileSync(`${ws.balthasar.cwd}/b.txt`, 'b\n')
const sha2 = await v.snapshot('balthasar', 'MAGI: after the reap')
console.log(`reap=${busy} ${sha !== before} ${sha2 !== sha}`)
JS
  chmod 644 "$TMP/reap.mjs"
  r_out=$(timeout 120 /usr/local/bin/magi-entrypoint node "$TMP/reap.mjs" 2>&1)
  got_r=$(echo "$r_out" | sed -n 's/^reap=//p' | head -n 1)
  if [ -e "$B_WT/.git/index.lock" ]; then fail "$name" 'a stale index.lock is left'
  elif [ -z "$got_r" ]; then fail "$name" "$(echo "$r_out" | tail -n 4 | one_line) $(one_line <"$TMP/slow.log")"
  elif [ "${got_r%% *}" != 1 ]; then fail "$name" "no git of balthasar's was running at the reap (the check proves nothing): [$got_r]"
  elif [ "$got_r" != '1 true true' ]; then fail "$name" "snapshot during the reap / after it: [$got_r]"
  else pass "$name"; fi
fi

rm -rf "$CONV" "$CHECK_PROJECT" /data/check-guess

# --- keys from the read-only mount, installs as installer (Task 6) ------------------------------------------------------

STAGE_ID=check-stage
STAGE=/data/staging/$STAGE_ID/1
as_installer() { setpriv --reuid=installer --regid=installer --init-groups env HOME=/home/installer "$@"; }
as_magi mkdir -p "$STAGE" 2>/dev/null

name='installer cannot read keys, /data/work, the pg password'
# installer runs the packages' own install code: it reaches a staging folder MAGI made (else the refusals below prove nothing) and
# none of: the key mount, MAGI's data (work, uploads, an installed agent opened to the Magi), the database password, magi's home.
OTHER=/data/agents/check-other
mkdir -p "$OTHER"; echo x >"$OTHER/f"; chown -R magi:g-agents "$OTHER"; chmod 2750 "$OTHER"; chmod 640 "$OTHER/f"
reach=
as_installer touch "$STAGE/by-installer" 2>/dev/null || reach="$reach cannot-write-staging"
for p in "$KEY_FILE" /run/magi-secrets/pg-password "$OTHER/f"; do as_installer cat "$p" >/dev/null 2>&1 && reach="$reach read:$p"; done
for d in "$KEYS" /srv/magi-host /data/work /data/uploads "$OTHER" /home/magi /run/magi-secrets /data/models/melchior; do
  as_installer ls -A "$d" >/dev/null 2>&1 && reach="$reach list:$d"
done
rm -rf "$OTHER"
if [ -z "$reach" ]; then pass "$name"; else fail "$name" "installer:$reach"; fi

name='magi reads the key mount read-only (write fails)'
r_read=no; as_magi cat "$KEY_FILE" >/dev/null 2>&1 && r_read=yes
w_magi=no; as_magi touch "$KEYS/.check-write" 2>/dev/null && w_magi=yes
# Root bypasses permission bits: only a read-only mount stops it.
w_root=no; touch "$KEYS/.check-write" 2>/dev/null && w_root=yes && rm -f "$KEYS/.check-write"
if [ ! -e "$KEY_FILE" ]; then fail "$name" "no $KEY_FILE in the keys folder"
elif [ "$r_read" != yes ]; then fail "$name" 'magi cannot read the key file'
elif [ "$w_magi" = yes ] || [ "$w_root" = yes ]; then fail "$name" "the key mount is writable (magi: $w_magi, root: $w_root)"
else pass "$name"; fi

name='a Magus cannot read the key mount'
reach=
for u in melchior balthasar casper; do
  setpriv --reuid=$u --regid=$u --init-groups ls -A "$KEYS" >/dev/null 2>&1 && reach="$reach $u:list"
  setpriv --reuid=$u --regid=$u --init-groups cat "$KEY_FILE" >/dev/null 2>&1 && reach="$reach $u:read"
done
if [ -z "$reach" ]; then pass "$name"; else fail "$name" "reached:$reach"; fi

name='magi-install runs only npm, uv, tar or unzip as installer, with cwd inside /data/staging/<id>/<version>'
# The allowed form works (an empty tar written by installer), and everything else is refused: another command, a path to one, a cwd
# outside a version folder (also through a link), as a Magus, a hostile PATH or BASH_ENV.
inst() { (cd "$1" && shift && as_magi sudo -n -u installer /usr/local/bin/magi-install "$@") 2>&1; }
as_magi rm -f "$STAGE/ok.tar"
o_ok=$(inst "$STAGE" tar -cf ok.tar --files-from /dev/null); r_ok=$?
owner=$(stat -c %U "$STAGE/ok.tar" 2>/dev/null)
as_magi ln -sfn /data/work "$STAGE/out-link" 2>/dev/null
bad=
for c in "bash -c id" "id" "/usr/bin/tar --version" "node -e 1" "../../bin/bash -c id"; do
  # shellcheck disable=SC2086
  o=$(inst "$STAGE" $c); [[ $o == *uid=* || $o == *GNU* ]] && bad="$bad [$c ran]"; [[ $o == *refused* ]] || bad="$bad [$c: $(echo "$o" | one_line)]"
done
for d in /tmp /data/staging "/data/staging/$STAGE_ID" "$STAGE/out-link"; do
  o=$(inst "$d" tar --version); [[ $o == *refused* ]] || bad="$bad [cwd $d: $(echo "$o" | one_line)]"
done
o=$(cd "$STAGE" && as_magi sudo -n -u melchior /usr/local/bin/magi-install tar --version 2>&1); [[ $o == *GNU* ]] && bad="$bad [as melchior ran]"
hostile=$(mktemp -d /tmp/magi-hostile.XXXXXX)
printf '#!/bin/sh\necho HOSTILE_TAR\n' >"$hostile/tar"; printf 'echo HOSTILE_BASH_ENV\n' >"$hostile/bash_env"
chmod 755 "$hostile" "$hostile/tar"; chmod 644 "$hostile/bash_env"
o=$(cd "$STAGE" && as_magi env PATH="$hostile:/usr/bin:/bin" BASH_ENV="$hostile/bash_env" ENV="$hostile/bash_env" \
  sudo -n -u installer --preserve-env=PATH,BASH_ENV,ENV /usr/local/bin/magi-install tar --version 2>&1)
rm -rf "$hostile"
[[ $o == *HOSTILE_* ]] && bad="$bad [hostile code ran]"
if [ $r_ok -ne 0 ] || [ "$owner" != installer ]; then fail "$name" "the allowed tar: exit $r_ok owner ${owner:-none} $(echo "$o_ok" | one_line)"
elif [ -n "$bad" ]; then fail "$name" "$bad"
else pass "$name"; fi

name='a link planted in staging never brings a key into /data/agents'
# install() + realInstallIo through sudoLauncher, as MAGI's Install does: a "binary" agent whose archive holds a link to the key file
# is refused (nothing in /data/agents, staging removed); the same archive without the link installs: owned by magi, nothing
# group/other-writable, the archive's files unpacked by installer.
src=$TMP/pkg; mkdir -p "$src/bin"; printf '#!/bin/sh\necho hi\n' >"$src/bin/agent"; chmod 755 "$src/bin/agent"
tar -cf "$TMP/good.tar" -C "$src" .
ln -s "$KEY_FILE" "$src/leak"
tar -cf "$TMP/leak.tar" -C "$src" .
chmod 644 "$TMP/good.tar" "$TMP/leak.tar"; chmod 755 "$TMP"
cat >"$TMP/stage.mjs" <<'JS'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { install } from '/opt/magi/server/dist/agents/install.js'
import { sudoLauncher } from '/opt/magi/server/dist/agents/launch.js'
import { realInstallIo } from '/opt/magi/server/dist/agents/realIo.js'
const [id, tarFile] = process.argv.slice(2)
const data = readFileSync(tarFile)
const fakeFetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.length) })
const a = { id, name: id, version: '1.0.0', description: '', distribution: { binary: { 'linux-any': { archive: 'https://example.invalid/a.tar', cmd: './bin/agent', sha256: createHash('sha256').update(data).digest('hex') } } } }
try {
  const r = await install('/data', a, 'linux-any', realInstallIo(fakeFetch, process.env, sudoLauncher(), { contained: true }))
  console.log('result=ok ' + r.command)
} catch (e) { console.log('result=' + e.message) }
JS
chmod 644 "$TMP/stage.mjs"
rm -rf /data/agents/check-leak /data/agents/check-good
o_leak=$(timeout 60 /usr/local/bin/magi-entrypoint node "$TMP/stage.mjs" check-leak "$TMP/leak.tar" 2>&1)
o_good=$(timeout 60 /usr/local/bin/magi-entrypoint node "$TMP/stage.mjs" check-good "$TMP/good.tar" 2>&1)
keyhash=$(sha <"$KEY_FILE")
copied=$(find /data/agents -xdev -type f -exec sha256sum {} + 2>/dev/null | awk -v h="$keyhash" '$1 == h {print $2}' | one_line)
g_bad=$(find /data/agents/check-good \( ! -user magi -o -perm /go=w \) ! -type l 2>/dev/null | one_line)
left=$(ls -A /data/staging/check-leak /data/staging/check-good 2>/dev/null | one_line)
if [ -n "$copied" ]; then fail "$name" "the key was copied to: $copied"
elif [[ $o_leak != *result=install\ failed*outside* ]]; then fail "$name" "the leaking archive: $(echo "$o_leak" | one_line)"
elif [ -e /data/agents/check-leak ]; then fail "$name" 'the refused install left /data/agents/check-leak'
elif [[ $o_good != *result=ok* ]] || [ ! -x /data/agents/check-good/1.0.0/bin/agent ]; then fail "$name" "the clean archive did not install: $(echo "$o_good" | one_line)"
elif [ -n "$g_bad" ]; then fail "$name" "not magi's or group/other-writable: $g_bad"
elif [ -n "$left" ]; then fail "$name" "staging left: $left"
else pass "$name"; fi
rm -rf /data/agents/check-leak /data/agents/check-good "/data/staging/$STAGE_ID"

stage_install() { timeout 60 /usr/local/bin/magi-entrypoint node "$TMP/stage.mjs" "$1" "$TMP/good.tar" 2>&1; }

name='installer cannot redirect staging with a symlink'
# installer cannot create anything in /data/staging (2750), so no link of its own where MAGI resolves staging/<id>; and a link found
# there anyway (planted here by root) refuses the install: MAGI deletes, makes and chmods nothing through it (review C1).
RTARGET=/var/tmp/magi-check-target  # outside /data: the entrypoint (run by stage_install) sweeps o-bits there
mkdir -p "$RTARGET/1.0.0" "$RTARGET/.home-1.0.0"; echo keep >"$RTARGET/1.0.0/keep"
chown -R magi:magi "$RTARGET"; chmod 711 "$RTARGET"
before=$(cd "$RTARGET" && find . -printf '%p %m %U\n' | sort | one_line)
planted=no; as_installer ln -s "$RTARGET" /data/staging/check-redirect 2>/dev/null && planted=yes
rm -f /data/staging/check-redirect
ln -s "$RTARGET" /data/staging/check-redirect
o_r=$(stage_install check-redirect)
after=$(cd "$RTARGET" && find . -printf '%p %m %U\n' | sort | one_line)
rm -f /data/staging/check-redirect
if [ "$planted" = yes ]; then fail "$name" 'installer could create a link in /data/staging'
elif [[ $o_r != *"not a folder of MAGI's"* ]]; then fail "$name" "install through the link: $(echo "$o_r" | one_line)"
elif [ "$before" != "$after" ]; then fail "$name" "the link's target changed: [$before] -> [$after]"
elif [ -e /data/agents/check-redirect ]; then fail "$name" 'the refused install left /data/agents/check-redirect'
else pass "$name"; fi
rm -rf "$RTARGET"

name='install leaves no installer process'
# A process an install script left running (stood in for by a sleep as installer, in its own session): install() reaps installer
# after the install command, before it copies or removes staging (review I1).
setpriv --reuid=installer --regid=installer --init-groups setsid sleep 300 </dev/null >/dev/null 2>&1 &
sleep 1
had=$(ps -u installer -o stat=,pid= | awk '$1 !~ /^Z/ {print $2}' | one_line)
o_p=$(stage_install check-reap)
left=$(ps -u installer -o stat=,pid= | awk '$1 !~ /^Z/ {print $2}' | one_line)
if [ -z "$had" ]; then fail "$name" 'no installer process before the install (the check proves nothing)'
elif [[ $o_p != *result=ok* ]]; then fail "$name" "the install failed: $(echo "$o_p" | one_line)"
elif [ -n "$left" ]; then fail "$name" "installer processes left: $left"; pkill -KILL -u installer
else pass "$name"; fi
rm -rf /data/agents/check-reap

name="a killed install's staging is released and cleared before the next install"
# What a killed install (timeout, MAGI stopped) leaves: installer's folders 755 and 000, files inside, which magi cannot remove. The
# next install of that version releases them through magi-install (as installer) and clears them (review I2).
K=/data/staging/check-killed
as_magi mkdir -p "$K/1.0.0" "$K/.home-1.0.0"
as_installer bash -c "mkdir -p '$K/1.0.0/deep/x' '$K/.home-1.0.0/npm-cache/y' && echo a >'$K/1.0.0/deep/x/f' && echo b >'$K/.home-1.0.0/npm-cache/y/g' \
  && chmod 755 '$K/1.0.0/deep' '$K/.home-1.0.0/npm-cache' && chmod 000 '$K/1.0.0/deep/x' '$K/.home-1.0.0/npm-cache/y'"
stuck=no; as_magi touch "$K/1.0.0/deep/new" 2>/dev/null || stuck=yes
o_k=$(stage_install check-killed)
if [ "$stuck" != yes ]; then fail "$name" 'magi could write in the leftover (the check proves nothing)'
elif [[ $o_k != *result=ok* ]]; then fail "$name" "the next install: $(echo "$o_k" | one_line)"
elif [ -e "$K" ]; then fail "$name" "staging left: $(ls -A "$K" | one_line)"
else pass "$name"; fi
rm -rf "$K" /data/agents/check-killed

name='magi cannot run magi-launch as installer'
o=$(as_magi sudo -n -u installer /usr/local/bin/magi-launch "$FAKE/agent.sh" 2>&1); r=$?
if [ $r -ne 0 ] && [[ $o != *whoami=* ]]; then pass "$name"; else fail "$name" "exit $r: $(echo "$o" | one_line)"; fi

# --- Gemini's system settings (Task 7) --------------------------------------------------------------------------------

name='gemini system settings dir is root-owned and not writable by the Magus'
# Gemini 0.72.0 loads a system settings file only when the file and every folder above it are root's and not group/other
# writable (research/2026-12-02-gemini-project-file.md); the entrypoint makes one per Magus from the image's copy.
SYS_SRC=/usr/local/lib/magi/gemini-system-settings.json
bad=
for m in melchior balthasar casper; do
  d=/etc/magi/gemini/$m; f=$d/system-settings.json
  for p in /etc/magi /etc/magi/gemini "$d"; do
    [ -d "$p" ] && [ ! -L "$p" ] && [ "$(stat -c '%u %a' "$p")" = '0 755' ] || bad="$bad $p=$(stat -c '%U:%a' "$p" 2>/dev/null || echo missing)"
  done
  [ -f "$f" ] && [ ! -L "$f" ] && [ "$(stat -c '%u %a' "$f")" = '0 644' ] || bad="$bad $f=$(stat -c '%U:%a' "$f" 2>/dev/null || echo missing)"
  [ -f "$f" ] && cmp -s "$SYS_SRC" "$f" || bad="$bad $m:content"
  grep -q '"disableYoloMode": true' "$f" 2>/dev/null || bad="$bad $m:no-lock"
  [ -d "$FAKE" ] || continue
  as_magus "$m" cat "$f" >/dev/null 2>&1 || bad="$bad $m:cannot-read"
  as_magus "$m" touch "$d/planted" 2>/dev/null && bad="$bad $m:create"
  as_magus "$m" bash -c "echo '{}' >'$f'" 2>/dev/null && bad="$bad $m:write"
  as_magus "$m" rm -f "$f" 2>/dev/null && bad="$bad $m:rm"
  as_magus "$m" mv "$f" "$d/aside" 2>/dev/null && bad="$bad $m:mv"
done
if [ ! -d "$FAKE" ]; then fail "$name" 'no fake agent to run as a Magus (the check proves nothing)'
elif [ -n "$bad" ]; then fail "$name" "$bad"
else pass "$name"; fi

# --- the API login (Task 8) -------------------------------------------------------------------------------------------

name='a Magus curl to /api/conversations gets 401'
# The Magi share MAGI's network: a Magus that calls the API without the session cookie is refused (no curl in the image: node's
# http, the same request). The loopback address, the loopback name and the container address, each with the Host header a
# published-port browser request carries (ruling D7: 127.0.0.1:<port>, so the request reaches the login gate, not the DNS-rebinding
# guard, which the next line proves); /api/login/state stays open (the login page needs it).
if [ ! -d "$FAKE" ]; then fail "$name" 'no fake agent to run as a Magus (the check proves nothing)'
elif [ "${up:-no}" != yes ]; then fail "$name" 'the server did not start'
elif [ -z "${ip:-}" ]; then fail "$name" 'no container address (hostname -i): the check proves nothing'
else
  cat >"$TMP/api.mjs" <<'API'
// Ruling D7 (review I4): node:http, so the Host header is the one a published-port browser request carries (127.0.0.1:<port>) on
// every address, the container's included (fetch would always send the address itself, which the DNS-rebinding guard answers 403).
import { request } from 'node:http'
for (const url of process.argv.slice(2)) {
  const u = new URL(url)
  const line = await new Promise((ok) => {
    const r = request({ host: u.hostname, port: u.port, path: u.pathname, headers: { host: `127.0.0.1:${u.port}`, cookie: 'magi_session=' + '0'.repeat(64) }, timeout: 5000 }, (res) => {
      let b = ''
      res.on('data', (c) => (b += c))
      res.on('end', () => ok(`${url} ${res.statusCode} ${b.slice(0, 80)}`))
    })
    r.on('timeout', () => r.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })))
    r.on('error', (e) => ok(`${url} ERR ${e.code ?? e.message}`))
    r.end()
  })
  console.log(line)
}
API
  chmod 644 "$TMP/api.mjs"; chmod 755 "$TMP"
  o=$(as_magus melchior node "$TMP/api.mjs" "http://127.0.0.1:$PORT/api/conversations" "http://localhost:$PORT/api/conversations" "http://$ip:$PORT/api/conversations" "http://127.0.0.1:$PORT/api/login/state" 2>&1)
  who=$(as_magus melchior id -un 2>&1)
  if [ "$who" != melchior ]; then fail "$name" "the request did not run as melchior: $who"
  # D-08: with the owner rules in place the Magus never reaches the server at all (next lines), which is stronger than a 401.
  elif web_rules_present && [ "$(echo "$o" | grep -c ' ERR ')" -eq 4 ]; then pass "$name"
  elif [ "$(echo "$o" | grep -c ' 401 {"error":"login required"}')" -ne 3 ]; then fail "$name" "$(echo "$o" | one_line)"
  elif ! echo "$o" | grep -q "/api/login/state 200 "; then fail "$name" "login state not open: $(echo "$o" | one_line)"
  else pass "$name"; fi
fi

# --- the web port closed to the Magi (D-08) ---------------------------------------------------------------------------

cat >"$TMP/connect.mjs" <<'CONNECT'
// Prints one line per URL: "<url> <status>" or "<url> ERR <code>" when the connection itself fails. Ruling D7: node:http, with the
// Host header a published-port browser request carries (127.0.0.1:<port>), whatever address is dialled; a URL written "raw:<url>"
// keeps its own address as the Host (the DNS-rebinding guard's case). /mcp gets a POST.
import { request } from 'node:http'
for (const arg of process.argv.slice(2)) {
  const raw = arg.startsWith('raw:')
  const u = new URL(raw ? arg.slice(4) : arg)
  const mcp = u.pathname.endsWith('/mcp')
  const line = await new Promise((ok) => {
    const r = request({ host: u.hostname, port: u.port, path: u.pathname, method: mcp ? 'POST' : 'GET', headers: { ...(raw ? {} : { host: `127.0.0.1:${u.port}` }), 'content-type': 'application/json' }, timeout: 5000 }, (res) => {
      let b = ''
      res.on('data', (c) => (b += c))
      res.on('end', () => ok(`${arg} ${res.statusCode}${raw ? ' ' + b.slice(0, 80) : ''}`))
    })
    r.on('timeout', () => r.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })))
    r.on('error', (e) => ok(`${arg} ERR ${e.code ?? e.message}`))
    r.end(mcp ? '{}' : undefined)
  })
  console.log(line)
}
CONNECT
chmod 644 "$TMP/connect.mjs"; chmod 755 "$TMP"
as_uid() { local u=$1; shift; setpriv --reuid="$u" --regid="$u" --init-groups env HOME="/home/$u" "$@"; }

name='a Magus uid cannot connect to the web port'
# Loopback and the container address, and (review I-1) the host's published port through host.docker.internal where that name
# resolves (Docker Desktop: macOS, Windows; on Linux only with an extra_hosts entry): the host forwards it back to a MAGI container, so
# the rule must match any destination. Every URL must fail to connect.
if [ "${up:-no}" != yes ]; then fail "$name" 'the server did not start'
elif [ -z "${ip:-}" ]; then fail "$name" 'no container address (hostname -i): the check proves nothing'
else
  reached=
  urls=("http://127.0.0.1:$PORT/api/login/state" "http://$ip:$PORT/api/login/state")
  getent hosts host.docker.internal >/dev/null 2>&1 && urls+=("http://host.docker.internal:$PUB_PORT/api/login/state")
  for u in melchior balthasar casper installer runner synth; do
    o=$(as_uid "$u" node "$TMP/connect.mjs" "${urls[@]}" 2>&1)
    [ "$(echo "$o" | grep -c ' ERR ')" -eq "${#urls[@]}" ] || reached="$reached $u($(echo "$o" | one_line))"
  done
  if web_rules_present; then
    if [ -n "$reached" ]; then fail "$name" "the owner rules are present but these reached it:$reached"
    else pass "$name"; fi
  else
    # D08c: no rules (no NET_ADMIN here, or a kernel without the owner match): not a failure, the login and the /mcp token stay the boundary.
    echo "INFO $name: the owner rules could not be applied here, so the Magi still reach the web port ($(grep -m1 'could not close the web port' "$TMP/server.log" | cut -c1-160))"
  fi
fi

name='a Magus uid reaches /mcp on its own port'
if [ "${up:-no}" != yes ]; then fail "$name" 'the server did not start'
else
  o=$(as_uid melchior node "$TMP/connect.mjs" "http://127.0.0.1:$MCP_PORT/mcp" 2>&1)
  # 401: the server answered (no token sent); the per-session token is the auth, as before.
  if ! echo "$o" | grep -q " 401$"; then fail "$name" "$(echo "$o" | one_line)"
  else pass "$name"; fi
fi

name='magi reaches the web port'
if [ "${up:-no}" != yes ]; then fail "$name" 'the server did not start'
else
  o=$(as_magi node "$TMP/connect.mjs" "http://127.0.0.1:$PORT/api/login/state" "http://$ip:$PORT/api/login/state" 2>&1)
  if [ "$(echo "$o" | grep -c ' 200$')" -ne 2 ]; then fail "$name" "$(echo "$o" | one_line)"
  else pass "$name"; fi
fi

name='a request with a foreign Host header gets 403 forbidden host'
# Ruling D7: the lines above send Host 127.0.0.1:<port>; the DNS-rebinding guard (server/src/http.ts loopbackOnly) answers any other
# Host 403 before the login. As magi (the owner rules never match it), the container address sent as its own Host.
if [ "${up:-no}" != yes ]; then fail "$name" 'the server did not start'
elif [ -z "${ip:-}" ]; then fail "$name" 'no container address (hostname -i): the check proves nothing'
else
  o=$(as_magi node "$TMP/connect.mjs" "raw:http://$ip:$PORT/api/login/state" 2>&1)
  if ! echo "$o" | grep -q ' 403 {"error":"forbidden host"}'; then fail "$name" "$(echo "$o" | one_line)"
  else pass "$name"; fi
fi

# --- a file outside the Project (Task 9) ------------------------------------------------------------------------------

name='a Magus-only inbox file is not readable by the other Magi'
# A Conversation's folders made by prepareWorkspace, then MAGI's own copy (runtime/outsideFile.ts) of an approved file into
# melchior's inbox, through the entrypoint (as magi, its umask). The shared folder is a scratch one here: the check never writes
# in the user's real share. Its own Conversation and Project, removed afterwards.
if [ ! -d "$FAKE" ]; then fail "$name" 'no fake agent to run as a Magus (the check proves nothing)'
else
  ICONV=/data/work/check-inbox; IPROJECT=/data/projects/check-inbox-sample
  rm -rf "$ICONV" "$IPROJECT"
  OSHARE=$TMP/oshare
  mkdir -p "$OSHARE/notes"; echo 'outside plan' >"$OSHARE/notes/plan.txt"
  chmod 755 "$TMP" "$OSHARE" "$OSHARE/notes"; chmod 644 "$OSHARE/notes/plan.txt"
  cat >"$TMP/inbox.mjs" <<'JS'
import { checkRequest, copyToInbox } from '/opt/magi/server/dist/runtime/outsideFile.js'
import { linuxOwnership } from '/opt/magi/server/dist/runtime/owner.js'
import { inboxOf, prepareWorkspace } from '/opt/magi/server/dist/runtime/workspace.js'
const share = process.argv[2]
const own = linuxOwnership()
await prepareWorkspace('/data/projects/check-inbox-sample', '/data', 'check-inbox', own)
const c = checkRequest(share, 'notes/plan.txt')
if (!c.ok) { console.log(`refused ${c.why}`); process.exit(0) }
const r = copyToInbox({ shareDir: share, rel: 'notes/plan.txt', real: c.real, inbox: inboxOf('/data', 'check-inbox', 'melchior'), own, magus: 'melchior' })
console.log(r.ok ? `copied ${r.path}` : `refused ${r.why}`)
JS
  chmod 644 "$TMP/inbox.mjs"
  o=$(timeout 30 /usr/local/bin/magi-entrypoint node "$TMP/inbox.mjs" "$OSHARE" 2>&1)
  f=$(echo "$o" | sed -n 's/^copied //p' | tail -n 1)
  ib=$ICONV/inbox-melchior
  bad=
  if [ -z "$f" ] || [ ! -f "$f" ]; then fail "$name" "MAGI did not copy the file: $(echo "$o" | tail -n 3 | one_line)"
  else
    [ "$(stat -c '%U %G %a' "$ib")" = 'magi g-melchior 2750' ] || bad="$bad inbox=$(stat -c '%U:%G:%a' "$ib")"
    [ "$(stat -c '%U %G %a' "$f")" = 'magi g-melchior 640' ] || bad="$bad file=$(stat -c '%U:%G:%a' "$f")"
    for m in balthasar casper; do
      as_magus "$m" cat "$f" >/dev/null 2>&1 && bad="$bad $m-read"
      as_magus "$m" ls "$ib" >/dev/null 2>&1 && bad="$bad $m-ls"
    done
    as_magus melchior bash -c "echo x >'$ib/planted'" 2>/dev/null && bad="$bad melchior-write-inbox"
    as_magus melchior bash -c "echo x >>'$f'" 2>/dev/null && bad="$bad melchior-write-file"
    own_read=$(as_magus melchior cat "$f" 2>&1)
    if [ "$own_read" != 'outside plan' ]; then fail "$name" "melchior cannot read its own inbox file (the check proves nothing): $(echo "$own_read" | one_line) [inbox $(stat -c '%U:%G:%a' "$ib") file $(stat -c '%U:%G:%a' "$f")$bad]"
    elif [ -n "$bad" ]; then fail "$name" "$bad"
    else pass "$name"; fi
  fi
  rm -rf "$ICONV" "$IPROJECT"
fi

# --- uploaded files (Task 10) ---------------------------------------------------------------------------------------

name='a Magus-only file is not readable by the other Magi'
# MAGI's own save (runtime/uploads.ts) through the entrypoint (as magi, its umask), with the Conversation's ownership: one file for
# melchior only, one shared. The database is not needed for the files: the row insert goes to a stand-in. Removed afterwards.
if [ ! -d "$FAKE" ]; then fail "$name" 'no fake agent to run as a Magus (the check proves nothing)'
else
  UCONV=/data/uploads/check-uploads
  rm -rf "$UCONV"
  cat >"$TMP/uploads.mjs" <<'JS'
import { linuxOwnership } from '/opt/magi/server/dist/runtime/owner.js'
import { Uploads } from '/opt/magi/server/dist/runtime/uploads.js'
const up = new Uploads({ query: async () => ({ rows: [], rowCount: 1 }) }, '/data', linuxOwnership())
await up.prepare('check-uploads')
const mine = await up.save('check-uploads', 'melchior', '../../keys/anthropic.key', Buffer.from('melchior only\n'))
const shared = await up.save('check-uploads', 'shared', 'plan.txt', Buffer.from('shared plan\n'))
console.log(`mine ${up.pathFor(mine)}`)
console.log(`shared ${up.pathFor(shared)}`)
JS
  chmod 644 "$TMP/uploads.mjs"
  o=$(timeout 30 /usr/local/bin/magi-entrypoint node "$TMP/uploads.mjs" 2>&1)
  mf=$(echo "$o" | sed -n 's/^mine //p' | tail -n 1)
  sf=$(echo "$o" | sed -n 's/^shared //p' | tail -n 1)
  bad=
  if [ -z "$mf" ] || [ ! -f "$mf" ] || [ -z "$sf" ] || [ ! -f "$sf" ]; then fail "$name" "MAGI did not save the files: $(echo "$o" | tail -n 3 | one_line)"
  else
    case "$mf" in "$UCONV"/melchior/*-anthropic.key) ;; *) bad="$bad stored-as=$mf";; esac
    [ "$(stat -c '%U %a' "$UCONV")" = 'magi 711' ] || bad="$bad conv=$(stat -c '%U:%G:%a' "$UCONV")"
    [ "$(stat -c '%U %G %a' "$UCONV/melchior")" = 'magi g-melchior 2750' ] || bad="$bad dir=$(stat -c '%U:%G:%a' "$UCONV/melchior")"
    [ "$(stat -c '%U %G %a' "$mf")" = 'magi g-melchior 640' ] || bad="$bad file=$(stat -c '%U:%G:%a' "$mf")"
    [ "$(stat -c '%U %G %a' "$UCONV/shared")" = 'magi g-magi-all 2750' ] || bad="$bad shared-dir=$(stat -c '%U:%G:%a' "$UCONV/shared")"
    [ "$(stat -c '%U %G %a' "$sf")" = 'magi g-magi-all 640' ] || bad="$bad shared-file=$(stat -c '%U:%G:%a' "$sf")"
    for m in balthasar casper; do
      as_magus "$m" cat "$mf" >/dev/null 2>&1 && bad="$bad $m-read"
      as_magus "$m" ls "$UCONV/melchior" >/dev/null 2>&1 && bad="$bad $m-ls"
    done
    for m in melchior balthasar casper; do
      [ "$(as_magus "$m" cat "$sf" 2>&1)" = 'shared plan' ] || bad="$bad $m-cannot-read-shared"
      as_magus "$m" bash -c "echo x >>'$sf'" 2>/dev/null && bad="$bad $m-write-shared"
      as_magus "$m" bash -c "echo x >'$UCONV/shared/planted'" 2>/dev/null && bad="$bad $m-add-shared"
    done
    as_magus melchior bash -c "echo x >>'$mf'" 2>/dev/null && bad="$bad melchior-write-file"
    own_read=$(as_magus melchior cat "$mf" 2>&1)
    if [ "$own_read" != 'melchior only' ]; then fail "$name" "melchior cannot read its own file (the check proves nothing): $(echo "$own_read" | one_line)$bad"
    elif [ -n "$bad" ]; then fail "$name" "$bad"
    else pass "$name"; fi
  fi
  rm -rf "$UCONV"
fi

name='deleting a Conversation removes files a Magus locked with its own group'
# A Conversation's work folder as MAGI makes it (711; melchior's clone g-melchior 2770, its config 3770). Melchior, as itself, leaves
# a folder in its clone locked with its personal group (melchior, which magi is not in) and 700, a file in its config, and a link to a
# folder of MAGI's outside the tree. MAGI's own delete (runtime/workspace.ts removeWorkspace + magusClearer, through sudo as in the
# server) must remove the whole work folder and leave the link's target untouched.
if [ ! -d "$FAKE" ]; then fail "$name" 'no fake agent to run as a Magus (the check proves nothing)'
else
  DCONV=/data/work/check-del
  OUTSIDE=/data/check-del-outside
  rm -rf "$DCONV" "$OUTSIDE"
  as_magi mkdir -p "$DCONV/wt-melchior" "$DCONV/cfg-melchior" "$DCONV/mirror" "$OUTSIDE"
  as_magi bash -c "echo keep >'$OUTSIDE/keep.txt'; echo m >'$DCONV/mirror/HEAD'"
  chmod 711 "$DCONV"
  chgrp g-melchior "$DCONV/wt-melchior" "$DCONV/cfg-melchior"
  chmod 2770 "$DCONV/wt-melchior"
  chmod 3770 "$DCONV/cfg-melchior"
  chmod 755 "$OUTSIDE"
  as_magus melchior bash -c "mkdir '$DCONV/wt-melchior/locked' && echo s >'$DCONV/wt-melchior/locked/secret' && chgrp melchior '$DCONV/wt-melchior/locked' && chmod 700 '$DCONV/wt-melchior/locked' && echo c >'$DCONV/cfg-melchior/state' && ln -s '$OUTSIDE' '$DCONV/wt-melchior/escape'" >/dev/null 2>&1
  cat >"$TMP/delete.mjs" <<'JS'
import { gated, sudoLauncher } from '/opt/magi/server/dist/agents/launch.js'
import { magusClearer, removeWorkspace } from '/opt/magi/server/dist/runtime/workspace.js'
try {
  await removeWorkspace('/data', 'check-del', magusClearer(gated(sudoLauncher()), '/usr/bin/git'))
  console.log('deleted')
} catch (e) {
  console.log(`refused ${e.message}`)
}
JS
  chmod 644 "$TMP/delete.mjs"
  # chmod 700 inside the setgid clone leaves 2700 (GNU chmod keeps a folder's setgid bit): locked all the same, magi cannot enter.
  if [ "$(stat -c '%G' "$DCONV/wt-melchior/locked" 2>/dev/null)" != 'melchior' ] || [ "$(( 0$(stat -c '%a' "$DCONV/wt-melchior/locked") & 077 ))" != 0 ] || as_magi ls "$DCONV/wt-melchior/locked" >/dev/null 2>&1; then
    fail "$name" "melchior could not lock its folder away from magi (the check proves nothing): $(stat -c '%U:%G:%a' "$DCONV/wt-melchior/locked" 2>&1 | one_line)"
  else
    o=$(timeout 60 /usr/local/bin/magi-entrypoint node "$TMP/delete.mjs" 2>&1)
    bad=
    echo "$o" | grep -qx 'deleted' || bad="$bad delete=$(echo "$o" | tail -n 3 | tr '\n' ' ' | tail -c 600)"
    [ -e "$DCONV" ] && bad="$bad left=$(find "$DCONV" 2>/dev/null | head -n 5 | one_line)"
    [ "$(cat "$OUTSIDE/keep.txt" 2>/dev/null)" = 'keep' ] || bad="$bad outside-target-touched"
    if [ -n "$bad" ]; then fail "$name" "$bad"; else pass "$name"; fi
  fi
  rm -rf "$DCONV" "$OUTSIDE"
fi

# --- final review fixes ---------------------------------------------------------------------------------------------

name="a Magus's HOME is its own and not readable by the other Magi"
# Started the way MAGI starts an agent: magi's own HOME, USER and LOGNAME are preserved through sudo (server/src/agents/start.ts
# PASS); magi-launch must replace them with the Magus's (final review I1).
H=/data/agents/check-home
mkdir -p "$H"
cat >"$H/agent.sh" <<'AGENT'
#!/bin/bash
echo "home=$HOME user=$USER logname=$LOGNAME"
f="$HOME/.magi-check-home"
{ echo x >"$f" && rm -f "$f"; } 2>/dev/null && echo home_write=ok || echo home_write=denied
for o in melchior balthasar casper magi installer; do
  [ "/home/$o" = "$HOME" ] && continue
  ls "/home/$o" >/dev/null 2>&1 && echo "peer=$o"
done
echo peers_done
AGENT
chown -R magi:magi "$H"; chmod 755 "$H" "$H/agent.sh"
bad=
for m in melchior balthasar casper; do
  out=$(as_magi env USER=magi LOGNAME=magi sudo -n -u "$m" --preserve-env=PATH,HOME,USER,LOGNAME /usr/local/bin/magi-launch "$H/agent.sh" 2>&1)
  mode=$(stat -c '%a %U' "/home/$m")
  [[ $out == *"home=/home/$m user=$m logname=$m"* ]] || bad+="$m: $(echo "$out" | head -n 1 | one_line); "
  [[ $out == *home_write=ok* ]] || bad+="$m cannot write its HOME; "
  [[ $out != *peer=* ]] || bad+="$m reads $(echo "$out" | sed -n 's/^peer=//p' | one_line); "
  [[ $out == *peers_done* ]] || bad+="$m: the agent did not finish; "
  [ "$mode" = "700 $m" ] || bad+="/home/$m is $mode; "
done
rm -rf "$H"
if [ -z "$bad" ]; then pass "$name"; else fail "$name" "$bad"; fi

name='git on a Project owned by another uid works'
# The share can show another owner than magi inside the container (Docker Desktop on Windows, a Linux MAGI_UID that is not the
# share's owner): MAGI's own git on the Project names exactly it as safe.directory (final review I2). Run with the server's code.
G=$(mktemp -d /tmp/magi-check-owner.XXXXXX); chmod 755 "$G"
mkdir -p "$G/proj" "$G/data"
git init -q -b main "$G/proj" && git -C "$G/proj" -c user.name=check -c user.email=check@example.invalid commit -q --allow-empty -m one
chown -R 4242:magi "$G/proj"; chmod -R g+rwX "$G/proj"; chown magi:magi "$G/data"
cat >"$G/t.mjs" <<'JS'
import { mirrorOf, prepareWorkspace } from '/opt/magi/server/dist/runtime/workspace.js'
import { gitVersions } from '/opt/magi/server/dist/runtime/versions.js'
import { directLauncher, gated } from '/opt/magi/server/dist/agents/launch.js'
import { noOwnership } from '/opt/magi/server/dist/runtime/owner.js'
const [proj, data] = process.argv.slice(2)
try {
  const ws = await prepareWorkspace(proj, data, 'check-owner', noOwnership)
  const v = gitVersions(proj, ws, 'check-owner', mirrorOf(data, 'check-owner'), gated(directLauncher))
  const sha = await v.head('casper')
  await v.publish(sha)
  console.log(`ok ${sha}`)
} catch (e) {
  console.log(`error: ${String(e instanceof Error ? e.message : e).split('\n').slice(0, 2).join(' | ')}`)
}
JS
chmod 644 "$G/t.mjs"
bite=$(cd "$G" && as_magi git -C "$G/proj" rev-parse HEAD 2>&1)
out=$(cd "$G" && as_magi node "$G/t.mjs" "$G/proj" "$G/data" 2>&1)
ref=$(cat "$G/proj/.git/refs/heads/magi/check-owner" 2>/dev/null)
if [ "$(stat -c %u "$G/proj/.git")" != 4242 ]; then fail "$name" "the Project is not owned by uid 4242 (the check proves nothing)"
elif [[ $bite != *dubious* ]]; then fail "$name" "plain git as magi does not refuse the Project (the check proves nothing): $(echo "$bite" | one_line)"
elif [[ $out != ok* ]]; then fail "$name" "$(echo "$out" | one_line)"
elif [ "ok $ref" != "$out" ]; then fail "$name" "magi/check-owner in the Project is [${ref:-none}], published: $out"
else pass "$name"; fi
rm -rf "$G"

# --- the web page and one turn end to end over HTTP (Task 11) -------------------------------------------------------

name='the server serves the web page at / without a login, and an unknown /api path stays JSON'
cat >"$TMP/web.mjs" <<'JS'
const base = process.argv[2]
const page = await fetch(`${base}/`)
const body = await page.text()
const api = await fetch(`${base}/api/nope`)
const apiBody = await api.text()
// fetch would normalise %2e%2e away (WHATWG URL): node:http sends the path exactly as written.
const { request } = await import('node:http')
const raw = (path) => new Promise((ok, no) => {
  const u = new URL(base)
  const r = request({ host: u.hostname, port: u.port, path }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => ok({ status: res.statusCode, text: () => b })) })
  r.on('error', no)
  r.end()
})
const trav = await raw('/%2e%2e/%2e%2e/etc/passwd')
const travBody = trav.text()
console.log(`page=${page.status} ${page.headers.get('content-type')} root=${body.includes('id="root"')}`)
console.log(`api=${api.status} ${api.headers.get('content-type')} html=${apiBody.includes('<html')}`)
console.log(`trav=${trav.status} passwd=${travBody.includes('root:')}`)
JS
chmod 644 "$TMP/web.mjs"
o=$(as_magi node "$TMP/web.mjs" "http://127.0.0.1:$PORT" 2>&1)
if [ "${up:-no}" != yes ]; then fail "$name" 'the server did not start'
elif ! echo "$o" | grep -q '^page=200 text/html.* root=true'; then fail "$name" "GET /: $(echo "$o" | one_line)"
elif ! echo "$o" | grep -q '^api=401 application/json.* html=false'; then fail "$name" "GET /api/nope: $(echo "$o" | one_line)"
elif ! echo "$o" | grep -q '^trav=4[0-9][0-9] passwd=false'; then fail "$name" "traversal: $(echo "$o" | one_line)"
else pass "$name"; fi

# A second MAGI server, started by the same entrypoint, on its own database (MAGI_DATABASE_NAME: never the user's login or
# Conversations), its own fake keys (never the real ones: no model is called), and a Project that is a git folder in the share,
# named the way docker/.env names it (MAGI_PROJECT_FOLDER, relative to the share).
# Driven only over HTTP, as the browser does: login setup, a custom fake ACP agent, a Conversation, one turn to MELCHIOR. The agent
# runs as melchior through sudo + magi-launch and writes a file; MAGI publishes melchior's version as magi/<conv> in the share's repo.
# Off MAGI's own ports: 5175 (web) and 5176 (/mcp) are the first server's, still running; this one's /mcp is E2E_MCP_PORT.
E2E_PORT=5177
E2E_MCP_PORT=5178
E2E_DB=magi_check_e2e
E2E=$TMP/e2e
E2E_AGENT=/data/agents/check-e2e
E2E_PROJECT=$SHARE/.magi-check-e2e
mkdir -p "$E2E/keys"
printf 'check-fake-anthropic' >"$E2E/keys/anthropic.key"
printf 'check-fake-e2e' >"$E2E/keys/check-e2e.key"
chown -R magi:magi "$E2E"; chmod 700 "$E2E" "$E2E/keys"; chmod 600 "$E2E/keys/"*
rm -rf "$E2E_AGENT"
mkdir -p "$E2E_AGENT"
cat >"$E2E_AGENT/agent.mjs" <<'AGENT'
#!/usr/bin/env node
// A fake ACP agent for the end-to-end check: answers initialize and session/new, and on each prompt writes check-e2e.txt in its
// working folder (its clone) with the user it runs as. It never prints its key.
import { writeFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { createInterface } from 'node:readline'
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n')
let cwd = process.cwd()
createInterface({ input: process.stdin }).on('line', (line) => {
  let m
  try { m = JSON.parse(line) } catch { return }
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  else if (m.method === 'session/new') { cwd = m.params?.cwd ?? cwd; send({ id: m.id, result: { sessionId: 'check-e2e-session' } }) }
  else if (m.method === 'session/prompt') {
    writeFileSync(`${cwd}/check-e2e.txt`, `written by ${userInfo().username}\n`)
    send({ method: 'session/update', params: { sessionId: m.params?.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'check-e2e done' } } } })
    send({ id: m.id, result: { stopReason: 'end_turn' } })
  } else if (m.method && m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'not supported by the check agent' } })
}).on('close', () => process.exit(0))
AGENT
chown -R magi:magi "$E2E_AGENT"; chmod 755 "$E2E_AGENT" "$E2E_AGENT/agent.mjs"
cat >"$TMP/e2e-db.mjs" <<'JS'
// Creates (fresh) or drops the end-to-end database, as magi, with the password file (never in argv or env).
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
const { Client } = createRequire('/opt/magi/server/')('pg')
const [mode, db] = process.argv.slice(2)
const c = new Client({ host: process.env.MAGI_DATABASE_HOST ?? 'postgres', user: 'magi', database: 'magi', password: readFileSync(process.env.MAGI_DATABASE_PASSWORD_FILE, 'utf8').trim() })
await c.connect()
await c.query(`drop database if exists ${db} with (force)`)
if (mode === 'create') await c.query(`create database ${db}`)
await c.end()
console.log(`db=${mode}`)
JS
chmod 644 "$TMP/e2e-db.mjs"
# The Project: a git folder the user made in the share (here as magi, so its files are MAGI_UID's like the user's on Linux).
rm -rf "$E2E_PROJECT"
proj_out=$(as_magi bash -c "set -e; mkdir '$E2E_PROJECT'; cd '$E2E_PROJECT'; git init -q -b main .; echo '# check' >README.md; git add README.md; git -c user.name=check -c user.email=check@magi.invalid commit -q -m init; git rev-parse HEAD" 2>&1); proj_rc=$?
db_out=$(timeout 30 /usr/local/bin/magi-entrypoint node "$TMP/e2e-db.mjs" create "$E2E_DB" 2>&1)
touch "$TMP/e2e-marker"; sleep 1
MAGI_PORT=$E2E_PORT MAGI_MCP_PORT=$E2E_MCP_PORT MAGI_DATABASE_NAME=$E2E_DB MAGI_KEYS_DIR=$E2E/keys MAGI_PROJECT_FOLDER=${E2E_PROJECT#$SHARE/} \
  /usr/local/bin/magi-entrypoint >"$TMP/e2e-server.log" 2>&1 &
E2E_PID=$!
e2e_up=no
for _ in $(seq 1 60); do
  kill -0 "$E2E_PID" 2>/dev/null || break
  if node -e 'fetch(process.argv[1]).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))' "http://127.0.0.1:$E2E_PORT/api/login/state" 2>/dev/null; then e2e_up=yes; break; fi
  sleep 0.5
done
cat >"$TMP/e2e.mjs" <<'JS'
// The browser's path over HTTP. Prints one `key=value` line per step; never the password, the cookie, the page token or a key.
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
const base = process.argv[2]
// S-53 (review I3): the setup needs the one-time token this server wrote to its data folder's setup-token file (600, magi's).
const tokenFile = process.argv[3]
let cookie = ''
// The page token (spec 2026-12-04 §6b): setup's body; sent as X-Magi-Session, and as ?session= on the event stream.
let page = ''
const call = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { ...(cookie ? { cookie } : {}), ...(page ? { 'x-magi-session': page } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  const set = r.headers.get('set-cookie')
  if (set) cookie = set.split(';')[0]
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: r.status, json, text }
}
const out = (k, v) => console.log(`${k}=${v}`)
const short = (r) => `${r.status} ${r.text.slice(0, 200).replace(/\s+/g, ' ')}`
try {
  const state = await call('GET', '/api/login/state')
  const denied = await call('GET', '/api/conversations')
  const password = randomBytes(18).toString('hex')
  // Without the token the setup is refused (S-53): nothing is set, so the next call still sets the password.
  const noToken = await call('POST', '/api/login/setup', { password })
  let setupToken = ''
  try { setupToken = readFileSync(tokenFile, 'utf8').trim() } catch (e) { out('error', `no setup token file ${tokenFile}: ${e.code ?? e.message}`) }
  const setup = await call('POST', '/api/login/setup', { password, setupToken })
  page = setup.json?.pageToken ?? ''
  const after = await call('GET', '/api/conversations')
  out('login', state.json?.setup === false && state.json?.setupToken === true && denied.status === 401 && noToken.status === 403 && setup.status === 200 && cookie && page && after.status === 200 ? 'ok' : `bad state=${short(state)} denied=${denied.status} notoken=${short(noToken)} setup=${short(setup)} after=${short(after)}`)
  const agent = await call('POST', '/api/agents', { custom: { id: 'check-e2e', command: '/data/agents/check-e2e/agent.mjs', args: [], keyEnv: 'CHECK_E2E_KEY', keyFile: 'check-e2e.key' } })
  const cfg = await call('GET', '/api/magi/config')
  const magi = Object.fromEntries(Object.entries(cfg.json?.magi ?? {}).map(([id, m]) => [id, { ...m, agent: 'check-e2e', model: 'default' }]))
  const put = await call('PUT', '/api/magi/config', { general: cfg.json?.general, magi })
  out('agent', agent.status === 201 && put.status === 204 ? 'ok' : `bad agent=${short(agent)} put=${short(put)}`)
  const conv = await call('POST', '/api/conversations')
  const id = conv.json?.id
  out('conv', id ?? `bad ${short(conv)}`)
  if (!id) process.exit(0)
  // The event stream opens the Conversation (its copies are made from the Project); the turn's events arrive here.
  const ac = new AbortController()
  const events = []
  const done = new Promise((ok) => {
    fetch(`${base}/api/conversations/${id}/events?session=${page}`, { headers: { cookie }, signal: ac.signal }).then(async (r) => {
      const dec = new TextDecoder()
      let buf = ''
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i)
          buf = buf.slice(i + 2)
          if (!frame.startsWith('data: ')) continue
          const e = JSON.parse(frame.slice(6))
          events.push(e)
          if (e.type === 'turn-end') ok()
        }
      }
      ok()
    }, () => ok())
  })
  const say = await call('POST', `/api/conversations/${id}/say`, { text: 'write the check file', to: 'melchior' })
  if (say.status >= 300) out('say', `bad ${short(say)}`)
  await Promise.race([done, new Promise((ok) => setTimeout(ok, 90_000))])
  ac.abort()
  const merged = events.find((e) => e.type === 'merge-done')
  const reply = events.find((e) => e.type === 'reply' && e.magus === 'melchior')
  const notes = events.filter((e) => e.type === 'system' || e.type === 'error').map((e) => String(e.text ?? '').slice(0, 160)).join(' | ')
  out('turn', merged && reply ? `ok ${merged.branch}` : `bad events=${events.map((e) => e.type).join(',')} notes=${notes}`)
  const del = await call('DELETE', `/api/conversations/${id}`)
  out('delete', del.status)
} catch (e) {
  out('error', String(e?.message ?? e).slice(0, 300))
}
JS
chmod 644 "$TMP/e2e.mjs"
e2e_out=
# The setup-token file of this server's data folder (/data, as the entrypoint starts it): written at its start, after the first
# server's (each start replaces the file), so it is this server's own token.
[ "$e2e_up" = yes ] && e2e_out=$(timeout 150 setpriv --reuid=magi --regid=magi --init-groups env HOME=/home/magi node "$TMP/e2e.mjs" "http://127.0.0.1:$E2E_PORT" /data/setup-token 2>&1)
e2e() { echo "$e2e_out" | sed -n "s/^$1=//p" | head -n 1; }
E2E_CONV=$(e2e conv)
why_e2e="end-to-end server not answering on 127.0.0.1:$E2E_PORT (db: $(echo "$db_out" | one_line)); log: $(tail -n 5 "$TMP/e2e-server.log" | one_line)"

name='end to end: login setup over HTTP, then the session cookie opens the API'
if [ "$e2e_up" != yes ]; then fail "$name" "$why_e2e"
elif [ "$(e2e login)" != ok ]; then fail "$name" "$(e2e login)$(e2e error) $(echo "$e2e_out" | head -n 3 | one_line)"
else pass "$name"; fi

name='end to end: a Conversation on a Project from a folder in the share'
if [ $proj_rc -ne 0 ]; then fail "$name" "could not make the Project in the share: $(echo "$proj_out" | one_line)"
elif [ "$e2e_up" != yes ]; then fail "$name" "$why_e2e"
elif [ "$(e2e agent)" != ok ]; then fail "$name" "custom fake agent: $(e2e agent)"
elif ! [[ $E2E_CONV =~ ^[0-9a-f-]{36}$ ]]; then fail "$name" "no Conversation: $E2E_CONV $(e2e error)"
else pass "$name"; fi

name='end to end: a fake-agent turn runs as the Magus through sudo'
turn=$(e2e turn)
file=
[ -n "$E2E_CONV" ] && file=$(as_magi git -C "$E2E_PROJECT" show "refs/heads/magi/$E2E_CONV:check-e2e.txt" 2>&1)
if [ "$e2e_up" != yes ]; then fail "$name" "$why_e2e"
elif [[ $turn != ok* ]]; then fail "$name" "turn: ${turn:-none} $(e2e error); log: $(tail -n 3 "$TMP/e2e-server.log" | one_line)"
elif [ "$file" != 'written by melchior' ]; then fail "$name" "the agent's file in magi/$E2E_CONV is [$(echo "$file" | one_line)]"
else pass "$name"; fi

name="end to end: the merged branch is in the share's repo, owned like magi's own files (MAGI_UID where the host keeps owners)"
# A Linux bind mount keeps numeric owners: what MAGI writes must be MAGI_UID:MAGI_GID, the host user's. Docker Desktop (macOS,
# Windows) maps owners itself: a file in the share shows the container's starting user (root here) whoever wrote it, and the host
# file is the host user's. So the expected owner is the one a file magi writes directly shows; where that is MAGI_UID, it must be.
ref=$E2E_PROJECT/.git/refs/heads/magi/$E2E_CONV
probe=$SHARE/.magi-check-owner
rm -f "$probe"; as_magi touch "$probe" 2>/dev/null
want=$(stat -c '%u:%g' "$probe" 2>/dev/null); rm -f "$probe"
if [ -z "$E2E_CONV" ] || [ "$turn" != "ok magi/$E2E_CONV" ]; then fail "$name" "no merged branch (turn: ${turn:-none})"
elif ! as_magi git -C "$E2E_PROJECT" rev-parse -q --verify "refs/heads/magi/$E2E_CONV" >/dev/null 2>&1; then fail "$name" "magi/$E2E_CONV is not in the share's repo"
elif [ -z "$want" ]; then fail "$name" 'magi could not write a file in the share'
else
  # A host that keeps owners shows magi's own file as MAGI_UID: anything else there is a wrong id, not a mapping.
  # A mapping host (Docker Desktop) shows some of magi's files as MAGI_UID and others as the mapped owner (git's read-only objects
  # vs its refs): both are magi's there. A Magus's or any other id is wrong on every host.
  mapped=yes; [ "$want" = "$EXPECT_UID:$EXPECT_GID" ] && mapped=no
  also=$want; [ "$mapped" = yes ] && also=$EXPECT_UID:$EXPECT_GID
  new=$(find "$E2E_PROJECT" -newer "$TMP/e2e-marker" | wc -l)
  others=$(find "$E2E_PROJECT" -newer "$TMP/e2e-marker" -printf '%U:%G %p\n' | awk -v w="$want" -v a="$also" '$1 != w && $1 != a' | head -n 5 | one_line)
  if [ ! -f "$ref" ]; then fail "$name" "no loose ref file $ref"
  elif [ "$(stat -c '%u:%g' "$ref")" != "$want" ] && [ "$(stat -c '%u:%g' "$ref")" != "$also" ]; then fail "$name" "the ref file is $(stat -c '%u:%g' "$ref"), expected $want (MAGI_UID:MAGI_GID $EXPECT_UID:$EXPECT_GID, mapped by the host: $mapped)"
  elif [ "$new" -eq 0 ]; then fail "$name" 'MAGI wrote nothing in the Project (the check proves nothing)'
  elif [ -n "$others" ]; then fail "$name" "files MAGI wrote with another owner than $want: $others"
  else pass "$name"; fi
fi

kill "$E2E_PID" 2>/dev/null && wait "$E2E_PID" 2>/dev/null
E2E_PID=
timeout 30 /usr/local/bin/magi-entrypoint node "$TMP/e2e-db.mjs" drop "$E2E_DB" >/dev/null 2>&1
[ -n "$E2E_CONV" ] && [[ $E2E_CONV =~ ^[0-9a-f-]{36}$ ]] && rm -rf "/data/work/$E2E_CONV" "/data/uploads/$E2E_CONV"
rm -rf "$E2E_AGENT" "$E2E_PROJECT"

# --- reachable services: runner, magi-serve, the port pool (reachable services, Task 1) ------------------------------------

name='every published port is on 127.0.0.1, the service pool included'
pool_entry='127.0.0.1:${MAGI_SERVICE_PORTS:-5180-5189}:${MAGI_SERVICE_PORTS:-5180-5189}'
if [ ! -r "$COMPOSE" ]; then fail "$name" "compose file not readable at $COMPOSE"
else
  ports=$(ports_of)
  bad=$(echo "$ports" | awk 'NF && $2 !~ /^127\.0\.0\.1:/')
  if [ -n "$bad" ]; then fail "$name" "not on 127.0.0.1: $(echo "$bad" | one_line)"
  elif ! echo "$ports" | awk -v e="$pool_entry" '$1 == "magi" && $2 == e { f = 1 } END { exit !f }'; then
    fail "$name" "service magi does not publish the pool as $pool_entry"
  else pass "$name"; fi
fi

name='the /mcp port is not published'
# ${VAR:-default} or ${VAR-default} in a compose value: VAR's value in this container (compose passes the same .env), else the default.
expand_ref() {
  local v=$1 re='\$\{([A-Za-z_][A-Za-z0-9_]*):?-([^}]*)\}' val
  while [[ $v =~ $re ]]; do
    val=${!BASH_REMATCH[1]:-${BASH_REMATCH[2]}}
    v=${v/"${BASH_REMATCH[0]}"/$val}
  done
  echo "$v"
}
# Each ports entry's container side (after the last ':', ${VAR:-default} read as the check's own value or the default) must not be or
# hold MCP_PORT, and no entry may name MAGI_MCP_PORT.
if [ ! -r "$COMPOSE" ]; then fail "$name" "compose file not readable at $COMPOSE"
else
  hit=
  while read -r svc entry; do
    [ -n "$entry" ] || continue
    case $entry in *MAGI_MCP_PORT*) hit="$hit $svc:$entry"; continue ;; esac
    resolved=$(expand_ref "$entry")
    inner=${resolved##*:}; inner=${inner%%/*}
    first=${inner%%-*}; last=${inner##*-}
    if [[ $first =~ ^[0-9]+$ && $last =~ ^[0-9]+$ ]] && [ "$MCP_PORT" -ge "$first" ] && [ "$MCP_PORT" -le "$last" ]; then hit="$hit $svc:$entry"; fi
  done < <(ports_of)
  if [ -n "$hit" ]; then fail "$name" "published:$hit"
  elif ports_of | grep -q NETWORK_MODE_HOST; then fail "$name" 'a service runs on the host network (every port it opens is on the host)'
  else pass "$name"; fi
fi

as_runner() { setpriv --reuid=runner --regid=runner --init-groups env HOME=/home/runner "$@"; }
serve() { as_magi sudo -n -u runner /usr/local/bin/magi-serve "$@"; }

name='runner is not root and is in no group but its own'
if ! id runner >/dev/null 2>&1; then fail "$name" 'no user runner'
elif [ "$(id -u runner)" = 0 ] || [ "$(id -g runner)" = 0 ]; then fail "$name" "runner has id $(id -u runner):$(id -g runner)"
elif [ "$(id -Gn runner)" != runner ]; then fail "$name" "runner's groups: $(id -Gn runner)"
elif [ "$(stat -c '%a %U' /home/runner)" != '700 runner' ]; then fail "$name" "/home/runner is $(stat -c '%a %U' /home/runner)"
else pass "$name"; fi

name='runner cannot read the database password, a key file or a Magus home'
reach=
as_runner id -un >/dev/null 2>&1 || reach=' runner-cannot-run'
for p in /run/magi-secrets/pg-password "$KEY_FILE"; do as_runner cat "$p" >/dev/null 2>&1 && reach="$reach read:$p"; done
for d in /home/melchior "$KEYS" /srv/magi-host /home/magi /data /data/work /data/uploads /data/staging; do
  as_runner ls -A "$d" >/dev/null 2>&1 && reach="$reach list:$d"
done
if [ ! -e "$KEY_FILE" ]; then fail "$name" "no $KEY_FILE in the keys folder (the check proves nothing)"
elif [ -z "$reach" ]; then pass "$name"; else fail "$name" "runner:$reach"; fi

name='magi-serve refuses a folder outside /data/services/<conv>/<name>, a planted link, shell metacharacters and a cwd with .. or absolute, changing nothing'
SV_CONV=check-serve
serve clean "$SV_CONV" >/dev/null 2>&1
mkdir -p "$TMP/svc/app"; echo ok >"$TMP/svc/app/index.html"; chmod -R a+rX "$TMP/svc"; chmod 755 "$TMP"
tar -cf "$TMP/svc.tar" -C "$TMP/svc" .
o_prep=$(serve prepare "$SV_CONV" web <"$TMP/svc.tar" 2>&1); r_prep=$?
# Links a service could plant (it runs as runner, which owns /data/services): the Conversation's folder, a service name and a cwd,
# each pointing outside.
SV_LINKS=(/data/services/check-lnk "/data/services/$SV_CONV/lnk" "/data/services/$SV_CONV/web/app/out")
as_runner ln -sfn /data/work "${SV_LINKS[0]}" 2>/dev/null
as_runner ln -sfn /etc "${SV_LINKS[1]}" 2>/dev/null
as_runner ln -sfn /etc "${SV_LINKS[2]}" 2>/dev/null
planted=$(find "${SV_LINKS[@]}" -maxdepth 0 -type l -user runner 2>/dev/null | wc -l)
snapshot() { find /data -maxdepth 1 -printf '%p %U %m\n' 2>/dev/null; find /data/services -printf '%p %U %m %s\n' 2>/dev/null; }
before=$(snapshot)
bad=
while IFS='|' read -r label args; do
  # shellcheck disable=SC2086
  o=$(serve $args </dev/null 2>&1); r=$?
  [ $r -eq 2 ] && [[ $o == *refused* ]] || bad="$bad [$label: exit $r $(echo "$o" | one_line)]"
done <<'CASES'
prepare ../x y|prepare ../x y
run c n ../..|run check-serve web ../..
run c n /etc|run check-serve web /etc
run c n app/..|run check-serve web app/..
clean ..|clean ..
prepare conv with /|prepare a/b web
prepare name with /|prepare check-serve a/b
run conv with /|run a/b web .
run name with /|run check-serve a/b .
clean conv with /|clean check-serve/web
stop a name|stop x
CASES
# Arguments with spaces, newlines or shell metacharacters go as single words (an array, never a shell line).
refused() {
  local label=$1 o r; shift
  o=$(serve "$@" </dev/null 2>&1); r=$?
  [ $r -eq 2 ] && [[ $o == *refused* ]] || bad="$bad [$label: exit $r $(echo "$o" | one_line)]"
}
refused 'prepare through a linked conv' prepare check-lnk web
refused 'run through a linked conv' run check-lnk web .
refused 'run a linked name' run "$SV_CONV" lnk .
refused 'run a linked cwd' run "$SV_CONV" web app/out
# shellcheck disable=SC2016
for v in '$(id)' 'a;id' 'a`id`b' 'a b' $'a\nb' 'a|id' 'a&&id'; do
  refused "conv [$v]" prepare "$v" web
  refused "conv [$v] run" run "$v" web .
  refused "conv [$v] clean" clean "$v"
  refused "name [$v]" prepare "$SV_CONV" "$v"
  refused "name [$v] run" run "$SV_CONV" "$v" .
  refused "cwd [$v]" run "$SV_CONV" web "$v"
done
o=$(/usr/local/bin/magi-serve clean "$SV_CONV" 2>&1); r=$?
[ $r -eq 2 ] && [[ $o == *refused* ]] || bad="$bad [as root: exit $r $(echo "$o" | one_line)]"
after=$(snapshot)
[ -e /data/work/web ] && bad="$bad [prepare went through the linked conv: /data/work/web exists]"
rm -f "${SV_LINKS[@]}"
if [ $r_prep -ne 0 ] || [ ! -f "/data/services/$SV_CONV/web/app/index.html" ]; then fail "$name" "the allowed prepare: exit $r_prep $(echo "$o_prep" | one_line)"
elif [ "$planted" -ne 3 ]; then fail "$name" "runner planted $planted of the 3 links (the check proves nothing)"
elif [ -n "$bad" ]; then fail "$name" "$bad"
elif [ "$before" != "$after" ]; then fail "$name" "a refused call changed /data or /data/services: $(diff <(echo "$before") <(echo "$after") | one_line)"
else pass "$name"; fi

name='magi-serve stop cannot kill a magi process'
# A magi process that leads its own group (pid = pgid): not runner's, so stop refuses it (exit 2). One that leads no group: there is no
# group with its pid, so stop finds nothing to stop (exit 0, or 2). Both stay alive.
setpriv --reuid=magi --regid=magi --init-groups setsid sleep 300 </dev/null >/dev/null 2>&1 &
magi_leader=$!
setpriv --reuid=magi --regid=magi --init-groups sleep 300 </dev/null >/dev/null 2>&1 &
magi_plain=$!
sleep 0.3
o1=$(serve stop "$magi_leader" 2>&1); r1=$?
o2=$(serve stop "$magi_plain" 2>&1); r2=$?
sleep 0.3
alive1=no; kill -0 "$magi_leader" 2>/dev/null && alive1=yes
alive2=no; kill -0 "$magi_plain" 2>/dev/null && alive2=yes
lead=$(ps -o pgid= -p "$magi_leader" 2>/dev/null | tr -d ' ')
kill -KILL "$magi_leader" "$magi_plain" 2>/dev/null; wait "$magi_leader" "$magi_plain" 2>/dev/null
if [ "$lead" != "$magi_leader" ]; then fail "$name" "the magi group leader was not set up (pgid ${lead:-none}; the check proves nothing)"
elif [ "$alive1" != yes ] || [ "$alive2" != yes ]; then fail "$name" "a magi process was killed (leader alive: $alive1, other alive: $alive2)"
elif [ $r1 -ne 2 ] || { [ $r2 -ne 0 ] && [ $r2 -ne 2 ]; }; then fail "$name" "stop exit $r1 $(echo "$o1" | one_line); $r2 $(echo "$o2" | one_line)"
else pass "$name"; fi

name='magi-serve prepare + run answers HTTP 200 on the first pool port, as runner, and stop ends it'
# No python in the image: node's http server, started the way MAGI starts a declared command ($HOST and $PORT from the environment).
SV_PORT=${MAGI_SERVICE_PORTS:-5180-5189}; SV_PORT=${SV_PORT%%-*}
# shellcheck disable=SC2016
SV_CMD='exec node -e "require(\"http\").createServer((q, s) => s.end(\"ok\")).listen(+process.argv[1], process.argv[2])" "$PORT" "$HOST"'
# Started as MAGI starts it (spawn of sudo as magi): setpriv and env exec, so $! is sudo's pid.
# Two more variables are preserved through sudo on purpose: magi-serve must drop them.
setpriv --reuid=magi --regid=magi --init-groups env HOME=/home/magi MAGI_SERVICE_COMMAND="$SV_CMD" HOST=0.0.0.0 PORT="$SV_PORT" \
  LANG=C.UTF-8 MAGI_CHECK_LEAK=x NODE_ENV=x \
  sudo -n -u runner --preserve-env=MAGI_SERVICE_COMMAND,HOST,PORT,LANG,MAGI_CHECK_LEAK,NODE_ENV /usr/local/bin/magi-serve run "$SV_CONV" web app \
  </dev/null >"$TMP/serve.out" 2>"$TMP/serve.err" &
SV_SUDO=$!
status=none
for _ in $(seq 1 40); do
  status=$(node -e 'fetch(process.argv[1]).then(r => console.log(r.status), () => console.log("down"))' "http://127.0.0.1:$SV_PORT/" 2>/dev/null)
  [ "$status" = 200 ] && break
  sleep 0.25
done
SV_PG=$(sed -n 's/^magi-serve: pgid \([0-9][0-9]*\)$/\1/p' "$TMP/serve.err" | head -n 1)
sv_user=$(ps -o user= -p "${SV_PG:-0}" 2>/dev/null | tr -d ' ')
sv_pgid=$(ps -o pgid= -p "${SV_PG:-0}" 2>/dev/null | tr -d ' ')
sv_args=$(ps -o args= -p "${SV_PG:-0}" 2>/dev/null)
# Read as runner: the container's root has no CAP_SYS_PTRACE, so it cannot read another user's environ (as in the reap line above).
sv_environ=$(as_runner cat "/proc/${SV_PG:-0}/environ" 2>/dev/null | tr '\0' '\n')
sv_names=$(echo "$sv_environ" | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' | LC_ALL=C sort | tr '\n' ' ')
sv_groups=$(sed -n 's/^Groups:[[:space:]]*//p' "/proc/${SV_PG:-0}/status" 2>/dev/null | xargs)
o_stop=$(serve stop "${SV_PG:-0}" 2>&1); r_stop=$?
after_stop=$(node -e 'fetch(process.argv[1]).then(r => console.log(r.status), () => console.log("down"))' "http://127.0.0.1:$SV_PORT/" 2>/dev/null)
left=$(ps -e -o pgid=,user= | awk -v g="${SV_PG:-0}" '$1 == g' | one_line)
sleep 0.3
sudo_left=no
if kill -0 "$SV_SUDO" 2>/dev/null; then sudo_left=yes; kill "$SV_SUDO" 2>/dev/null; fi
wait "$SV_SUDO" 2>/dev/null
if [ "$status" != 200 ]; then fail "$name" "port $SV_PORT: ${status:-no answer}; stderr: $(one_line <"$TMP/serve.err")"
elif [ "$sv_user" != runner ]; then fail "$name" "the service (pid ${SV_PG:-?}) runs as ${sv_user:-?}"
elif [ $r_stop -ne 0 ]; then fail "$name" "stop exit $r_stop $(echo "$o_stop" | one_line)"
elif [ "$after_stop" != down ] || [ -n "$left" ]; then fail "$name" "after stop: port $after_stop, group left: ${left:-none}"
elif [ "$sudo_left" = yes ]; then fail "$name" 'sudo was still running after stop'
else pass "$name"; fi

name="magi-serve run: the pid it names leads the service's group; it gets only HOST PORT MAGI_SERVICE_COMMAND HOME PATH LANG and runner's group"
# MAGI stops a service by that process group (magi-serve stop <pgid>). magi-serve keeps its pid through every exec (setsid(1) does
# not fork when its caller is no group leader), so the service's own process is the leader. MAGI spawned sudo, whose pid differs:
# the INFO line below shows both.
if [ -z "$SV_PG" ]; then fail "$name" "no 'magi-serve: pgid <n>' line on stderr: $(one_line <"$TMP/serve.err")"
elif [ "$sv_pgid" != "$SV_PG" ]; then fail "$name" "pid $SV_PG is in group ${sv_pgid:-none}"
elif [[ $sv_args != node* ]]; then fail "$name" "pid $SV_PG is not the service: ${sv_args:-gone}"
elif grep -q -e 'MAGI_SERVICE_COMMAND=' -e 'PORT=' -e 'HOME=' "$TMP/serve.out" "$TMP/serve.err"; then fail "$name" 'magi-serve printed environment variables'
else
  # Exactly the six, plus what bash itself exports to the command it runs (PWD, SHLVL, _); MAGI_CHECK_LEAK and NODE_ENV must be gone.
  env_bad=
  for v in HOME HOST LANG MAGI_SERVICE_COMMAND PATH PORT; do [[ " $sv_names" == *" $v "* ]] || env_bad="$env_bad missing:$v"; done
  for v in $sv_names; do
    case "$v" in HOME|HOST|LANG|MAGI_SERVICE_COMMAND|PATH|PORT|PWD|SHLVL|_) ;; *) env_bad="$env_bad extra:$v" ;; esac
  done
  echo "$sv_environ" | grep -qx 'HOME=/home/runner' || env_bad="$env_bad HOME-not-runner's"
  echo "$sv_environ" | grep -qx 'PATH=/usr/local/bin:/usr/bin:/bin' || env_bad="$env_bad PATH-not-fixed"
  if [ -z "$sv_names" ]; then fail "$name" "could not read /proc/$SV_PG/environ (the check proves nothing)"
  elif [ -n "$env_bad" ]; then fail "$name" "environment:$env_bad"
  elif [ "$sv_groups" != "$(id -g runner)" ]; then fail "$name" "Groups: '${sv_groups}', expected only runner's $(id -g runner)"
  else pass "$name"; fi
fi
echo "INFO magi-serve run: sudo pid $SV_SUDO, service pgid ${SV_PG:-none}"

name='magi-serve clean removes the Conversation folder'
o=$(serve clean "$SV_CONV" 2>&1); r=$?
if [ $r -ne 0 ] || [ -e "/data/services/$SV_CONV" ]; then fail "$name" "exit $r $(echo "$o" | one_line)"
else pass "$name"; fi

# --- open defects, batch C (docker) -----------------------------------------------------------------------------------

# A preloaded library that does not exist: the dynamic loader of every program started with it in its environment prints one
# "cannot be preloaded" line, so the lines count the programs that got LD_PRELOAD.
LD_MARK=/nonexistent-magi-check.so
ld_lines() { grep -c "$LD_MARK" <<<"$1"; }

name='magi-launch passes the agent no SUDO_*, MAIL or LD_* variable'
# magi sets LD_PRELOAD, LD_LIBRARY_PATH and an LD_ name of its own on sudo's command line (SETENV allows it; glibc strips them from a
# setuid program's own environment, so --preserve-env cannot carry them); sudo adds SUDO_* and MAIL. magi-launch's own bash gets
# LD_PRELOAD (its one loader line is the control), and nothing it starts does: the agent sees none of these variables.
if [ ! -d "$FAKE" ]; then fail "$name" 'no fake agent folder'
else
  printf '#!/bin/bash\necho "whoami=$(whoami)"\nenv | sed -n "s/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/name=\\1/p"\n' >"$FAKE/env.sh"
  chown magi:magi "$FAKE/env.sh"; chmod 755 "$FAKE/env.sh"
  o=$(as_magi sudo -n -u melchior --preserve-env=PATH LD_PRELOAD="$LD_MARK" LD_LIBRARY_PATH=/nonexistent-magi-check LD_MAGI_CHECK=x \
    /usr/local/bin/magi-launch "$FAKE/env.sh" 2>&1)
  names=$(echo "$o" | sed -n 's/^name=//p' | LC_ALL=C sort | tr '\n' ' ')
  extra=
  for v in $names; do case "$v" in SUDO_*|MAIL|LD_*) extra="$extra $v" ;; esac; done
  if [[ $o != *whoami=melchior* ]]; then fail "$name" "the agent did not run: $(echo "$o" | one_line)"
  elif [ "$(ld_lines "$o")" -lt 1 ]; then fail "$name" "LD_PRELOAD never reached magi-launch (sudo dropped it: the check proves nothing): $(echo "$o" | one_line)"
  elif [ -n "$extra" ]; then fail "$name" "the agent got:$extra"
  elif [ "$(ld_lines "$o")" -gt 1 ]; then fail "$name" "$(ld_lines "$o") programs got LD_PRELOAD (expected magi-launch's own bash only)"
  else pass "$name"; fi
fi

# A staging folder for the lines below, made by MAGI (as magi), as install.ts makes one.
CS=/data/staging/check-c/1.0.0
rm -rf /data/staging/check-c
as_magi mkdir -p "$CS" 2>/dev/null
inst_c() { (cd "$CS" && as_magi sudo -n -u installer LD_PRELOAD="$LD_MARK" /usr/local/bin/magi-install "$@") 2>&1; }

name='magi-install and magi-serve drop LD_* before running any tool'
# The same preloaded library on sudo's command line: only the helper's own bash may load it. Without the drop, every tool
# the helper runs before its command (id, realpath, env, sed, ps, awk…) would print a line too.
o_i=$(inst_c tar --version); r_i=$?
o_s=$(as_magi sudo -n -u runner LD_PRELOAD="$LD_MARK" /usr/local/bin/magi-serve stop 999999999 2>&1); r_s=$?
if [ $r_i -ne 0 ] || [[ $o_i != *GNU* ]]; then fail "$name" "magi-install tar --version: exit $r_i $(echo "$o_i" | one_line)"
elif [ $r_s -ne 0 ]; then fail "$name" "magi-serve stop of no group: exit $r_s $(echo "$o_s" | one_line)"
elif [ "$(ld_lines "$o_i")" -lt 1 ] || [ "$(ld_lines "$o_s")" -lt 1 ]; then fail "$name" 'LD_PRELOAD never reached the helpers (the check proves nothing)'
elif [ "$(ld_lines "$o_i")" -gt 1 ]; then fail "$name" "under magi-install $(ld_lines "$o_i") programs got LD_PRELOAD"
elif [ "$(ld_lines "$o_s")" -gt 1 ]; then fail "$name" "under magi-serve $(ld_lines "$o_s") programs got LD_PRELOAD"
else pass "$name"; fi

name='the image has unzip, and magi-install runs it as installer'
# Zip-distributed agents: install.ts runs `unzip -o -q <archive> -d <staging>` through magi-install.
src=$TMP/zipsrc; mkdir -p "$src/bin"; printf '#!/bin/sh\necho hi\n' >"$src/bin/agent"; chmod 755 "$src/bin/agent"
zip_ok=no
command -v unzip >/dev/null 2>&1 && node -e '
  // A one-file zip (stored, no compression), written by hand: the image has unzip but no zip.
  const fs = require("fs"); const zlib = require("zlib")
  const data = fs.readFileSync(process.argv[1]); const name = Buffer.from("bin/agent")
  const crc = zlib.crc32 ? zlib.crc32(data) >>> 0 : (() => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 } let x = 0xffffffff; for (const b of data) x = t[(x ^ b) & 0xff] ^ (x >>> 8); return (x ^ 0xffffffff) >>> 0 })()
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(10, 4); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26)
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(0x031e, 4); cd.writeUInt16LE(10, 6); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE((0o100755 << 16) >>> 0, 38)
  const off = lh.length + name.length + data.length
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(cd.length + name.length, 12); end.writeUInt32LE(off, 16)
  fs.writeFileSync(process.argv[2], Buffer.concat([lh, name, data, cd, name, end]))
' "$src/bin/agent" "$TMP/agent.zip" && chmod 644 "$TMP/agent.zip" && chmod 755 "$TMP" && zip_ok=yes
o_z=$( (cd "$CS" && as_magi sudo -n -u installer /usr/local/bin/magi-install unzip -o -q "$TMP/agent.zip" -d "$CS") 2>&1); r_z=$?
if ! command -v unzip >/dev/null 2>&1; then fail "$name" 'no unzip in the image'
elif [ "$zip_ok" != yes ]; then fail "$name" 'could not write the test zip (the check proves nothing)'
elif [ $r_z -ne 0 ]; then fail "$name" "magi-install unzip: exit $r_z $(echo "$o_z" | one_line)"
elif [ "$(stat -c %U "$CS/bin/agent" 2>/dev/null)" != installer ] || [ "$(cat "$CS/bin/agent" 2>/dev/null)" != "$(cat "$src/bin/agent")" ]; then
  fail "$name" "the unzipped file: $(stat -c '%U %a' "$CS/bin/agent" 2>&1 | one_line)"
else pass "$name"; fi

name='a killed release leaves no installer process'
# magi-install release walks what installer made (find, one chmod per folder). MAGI's timeout SIGKILLs sudo, which cannot pass it
# on: the walk must die with it. 10000 folders keep the walk busy for seconds; sudo is killed after one.
rm -rf /data/staging/check-c; as_magi mkdir -p "$CS" 2>/dev/null
as_installer bash -c "mkdir -p '$CS'/t/{1..40}/{1..250}" 2>/dev/null
(cd "$CS" && exec setpriv --reuid=magi --regid=magi --init-groups env HOME=/home/magi sudo -n -u installer /usr/local/bin/magi-install release) \
  </dev/null >/dev/null 2>&1 &
rel=$!
sleep 1
walking=$(pgrep -u installer -x find | one_line)
kill -KILL "$rel" 2>/dev/null; wait "$rel" 2>/dev/null
sleep 0.5
left=$(ps -u installer -o stat=,pid=,args= | awk '$1 !~ /^Z/' | one_line)
pkill -KILL -u installer 2>/dev/null
rm -rf /data/staging/check-c
if [ -z "$walking" ]; then fail "$name" 'no find of installer was walking when sudo was killed (the check proves nothing)'
elif [ -n "$left" ]; then fail "$name" "installer processes left: $left"
else pass "$name"; fi

name='the /data permission sweep runs once per image version'
# A start before this line (the server's, or any earlier magi-entrypoint run: each takes the same sweep branch) recorded the image's
# version, which is the claim: once per image version, not which start did it. A later start skips the sweep (a file magi left open
# to others keeps its bit); with an older version in the marker, the sweep runs again and takes the bit off.
MARK=/data/.magi-swept
SW=/data/check-sweep
rm -f "$SW"; as_magi bash -c "echo x >'$SW' && chmod 644 '$SW'"
m0=$(cat "$MARK" 2>/dev/null); v0=$(cat /usr/local/lib/magi/image-version 2>/dev/null)
timeout 20 /usr/local/bin/magi-entrypoint true >/dev/null 2>&1
a1=$(stat -c %a "$SW" 2>/dev/null)
as_magi bash -c "printf old >'$MARK'"
timeout 20 /usr/local/bin/magi-entrypoint true >/dev/null 2>&1
a2=$(stat -c %a "$SW" 2>/dev/null); m2=$(cat "$MARK" 2>/dev/null)
rm -f "$SW"
if [ -z "$v0" ]; then fail "$name" 'no /usr/local/lib/magi/image-version in the image'
elif [ "$m0" != "$v0" ]; then fail "$name" "the marker after the earlier starts is [${m0:-none}], expected the image's version"
elif [ "$a1" != 644 ]; then fail "$name" "a start with the current version swept anyway (mode $a1)"
elif [ "$a2" != 640 ]; then fail "$name" "a start after a version change did not sweep (mode $a2)"
elif [ "$m2" != "$v0" ]; then fail "$name" "the marker was not updated after the sweep: [${m2:-none}]"
else pass "$name"; fi

name='a real uv install keeps every link and its Python inside /data/agents/<id>'
# One registry agent distributed with uvx, installed for real (network: the registry, PyPI, uv's Python) as MAGI's Install does it,
# under the id check-uv. Every link in the copy must resolve inside it, no script or pyvenv.cfg may name the staging folder, and
# the copied Python must run from its new place.
cat >"$TMP/uv.mjs" <<'JS'
import { REGISTRY_URL, parseRegistry } from '/opt/magi/server/dist/agents/catalog.js'
import { install } from '/opt/magi/server/dist/agents/install.js'
import { sudoLauncher } from '/opt/magi/server/dist/agents/launch.js'
import { realInstallIo } from '/opt/magi/server/dist/agents/realIo.js'
try {
  const res = await fetch(REGISTRY_URL)
  if (!res.ok) throw new Error(`registry: HTTP ${res.status}`)
  const a = parseRegistry(await res.json()).find((x) => x.distribution.uvx)
  if (!a) throw new Error('no uvx agent in the registry')
  console.log(`agent=${a.id} ${a.version} ${a.distribution.uvx.package}`)
  const r = await install('/data', { ...a, id: 'check-uv', distribution: { uvx: a.distribution.uvx } }, 'linux-any', realInstallIo(fetch, process.env, sudoLauncher(), { contained: true }))
  console.log(`result=ok ${r.command}`)
} catch (e) { console.log('result=' + String(e?.message ?? e).slice(0, 400)) }
JS
chmod 644 "$TMP/uv.mjs"; chmod 755 "$TMP"
rm -rf /data/agents/check-uv /data/staging/check-uv
o_uv=$(timeout 900 /usr/local/bin/magi-entrypoint node "$TMP/uv.mjs" 2>&1)
uv_cmd=$(echo "$o_uv" | sed -n 's/^result=ok //p' | head -n 1)
UVD=/data/agents/check-uv
out_links=$(find "$UVD" -type l 2>/dev/null | while IFS= read -r l; do t=$(realpath -m -- "$l"); [[ $t == "$UVD"/* ]] || echo "$l -> $t"; done | head -n 5 | one_line)
staging_named=$({ find "$UVD" -name pyvenv.cfg -type f 2>/dev/null; find "$UVD" -path '*/bin/*' -type f -size -64k 2>/dev/null; } | xargs -r grep -l -I -- '/data/staging/' 2>/dev/null | head -n 5 | one_line)
interp=; [ -n "$uv_cmd" ] && [ "$(head -c 2 "$uv_cmd" 2>/dev/null)" = '#!' ] && interp=$(head -n 1 "$uv_cmd" | sed 's/^#![[:space:]]*//; s/[[:space:]].*//')
prefix=; [ -n "$interp" ] && prefix=$(as_magi "$interp" -c 'import sys; print(sys.prefix)' 2>&1)
left=$(ls -A /data/staging/check-uv 2>/dev/null | one_line)
if [ -z "$uv_cmd" ]; then fail "$name" "the install failed: $(echo "$o_uv" | tail -n 3 | one_line)"
elif [ ! -x "$uv_cmd" ] || [[ $uv_cmd != "$UVD"/* ]]; then fail "$name" "the command $uv_cmd is not an executable inside $UVD"
elif [ -n "$out_links" ]; then fail "$name" "links leaving $UVD: $out_links"
elif [ -n "$staging_named" ]; then fail "$name" "files still naming the staging folder: $staging_named"
elif [ -z "$interp" ] || [[ $interp != "$UVD"/* ]]; then fail "$name" "the command's #! line names [${interp:-none}], not a Python inside $UVD"
elif [[ $prefix != "$UVD"/* ]]; then fail "$name" "the copied Python does not run from its place: $(echo "$prefix" | one_line)"
elif [ -n "$left" ]; then fail "$name" "staging left: $left"
else pass "$name"; fi
echo "INFO real uv install: $(echo "$o_uv" | sed -n 's/^agent=//p' | head -n 1)"
rm -rf "$UVD" /data/staging/check-uv

# --- a Project folder without git (S-07, spec 2026-12-04-plain-folder-projects) ----------------------------------------

name='plain folder owned by another uid: snapshot, merge and Apply, a second Apply, a user edit refused, with no .git in the folder'
# A scratch folder in a scratch share (the check never writes in the user's real share), owned by a uid that is not magi, as a
# host's files are on Docker Desktop or with other MAGI_UID/MAGI_GID: git's ownership check must not refuse it. MAGI's own code,
# through the entrypoint: the Conversation starts (snapshot into the store), casper's change is merged (published as magi/<conv> in
# the store), then Apply writes it to the folder. Its own Conversation and store, removed afterwards.
PSHARE=$TMP/pshare; PFOLDER=$PSHARE/proj; PCONV=/data/work/check-plain; PSTORE=/data/store/check-plain.git
rm -rf "$PSHARE" "$PCONV" "$PSTORE"
mkdir -p "$PFOLDER/src"
echo 'a' >"$PFOLDER/a.txt"; echo 'b' >"$PFOLDER/b.txt"; echo 'keep' >"$PFOLDER/src/keep.txt"
chmod 755 "$TMP"
chown -R 4242:4242 "$PSHARE"; chmod -R a+rwX "$PSHARE"
cat >"$TMP/plain.mjs" <<'JS'
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { gated, sudoLauncher } from '/opt/magi/server/dist/agents/launch.js'
import { storeOf } from '/opt/magi/server/dist/runtime/folderStore.js'
import { linuxOwnership } from '/opt/magi/server/dist/runtime/owner.js'
import { gitVersions } from '/opt/magi/server/dist/runtime/versions.js'
import { mirrorOf, prepareWorkspace, sourceOf } from '/opt/magi/server/dist/runtime/workspace.js'
const folder = process.argv[2]
const store = storeOf('/data', 'check-plain')
const ws = await prepareWorkspace(folder, '/data', 'check-plain', linuxOwnership(), { store })
console.log(`source=${sourceOf('/data', 'check-plain')}`)
const v = gitVersions(store, ws, 'check-plain', mirrorOf('/data', 'check-plain'), gated(sudoLauncher()), '/usr/bin/git', folder)
writeFileSync(`${ws.casper.cwd}/a.txt`, 'a merged\n')
unlinkSync(`${ws.casper.cwd}/b.txt`)
mkdirSync(`${ws.casper.cwd}/new`)
writeFileSync(`${ws.casper.cwd}/new/d.txt`, 'd\n')
const sha = await v.snapshot('casper', 'MAGI: CASPER answer, turn 1')
await v.publish(sha)
const before = await v.folder.changes()
console.log(`changes=${before.changes.map((c) => `${c.status}:${c.path}`).join(',')}`)
const r = await v.folder.apply(sha)
console.log(`apply=${JSON.stringify(r)}`)
console.log(`applied=${(await v.folder.changes()).applied}`)
// Review part 2 m14 (C1/C2): a second merge and Apply write only the new change; then a user edit since that Apply, which the next
// merge also changes, is refused and left as the user wrote it.
writeFileSync(`${ws.casper.cwd}/new/d.txt`, 'd twice\n')
const sha2 = await v.snapshot('casper', 'MAGI: CASPER answer, turn 2')
await v.publish(sha2)
console.log(`apply2=${JSON.stringify(await v.folder.apply(sha2))}`)
writeFileSync(`${folder}/src/keep.txt`, 'the user\n')
writeFileSync(`${ws.casper.cwd}/src/keep.txt`, 'keep merged\n')
const sha3 = await v.snapshot('casper', 'MAGI: CASPER answer, turn 3')
await v.publish(sha3)
console.log(`apply3=${JSON.stringify(await v.folder.apply(sha3))}`)
JS
chmod 644 "$TMP/plain.mjs"
p_out=$(timeout 120 /usr/local/bin/magi-entrypoint node "$TMP/plain.mjs" "$PFOLDER" 2>&1)
p() { echo "$p_out" | sed -n "s/^$1=//p" | head -n 1; }
if [ "$(p source)" != folder ]; then fail "$name" "the Conversation did not start on the plain folder: $(echo "$p_out" | tail -n 4 | one_line)"
elif [ "$(p changes)" != 'M:a.txt,D:b.txt,A:new/d.txt' ]; then fail "$name" "changes listed [$(p changes)]: $(echo "$p_out" | tail -n 3 | one_line)"
elif [ "$(p apply)" != '{"ok":true,"written":3}' ]; then fail "$name" "Apply answered [$(p apply)]: $(echo "$p_out" | tail -n 3 | one_line)"
elif [ "$(p applied)" != true ]; then fail "$name" 'the list does not say applied after Apply'
elif [ "$(p apply2)" != '{"ok":true,"written":1}' ]; then fail "$name" "the second Apply answered [$(p apply2)]: $(echo "$p_out" | tail -n 3 | one_line)"
elif [ "$(p apply3)" != '{"ok":false,"conflicts":[{"path":"src/keep.txt","why":"you changed it since the last Apply"}]}' ]; then fail "$name" "the Apply over a user edit answered [$(p apply3)]: $(echo "$p_out" | tail -n 3 | one_line)"
elif [ "$(cat "$PFOLDER/a.txt" 2>&1)" != 'a merged' ] || [ -e "$PFOLDER/b.txt" ] || [ "$(cat "$PFOLDER/new/d.txt" 2>&1)" != 'd twice' ]; then
  fail "$name" "the folder does not hold the merges: $(ls -lAR "$PFOLDER" 2>&1 | one_line)"
elif [ -e "$PFOLDER/.git" ] || [ -e "$PSHARE/.git" ]; then fail "$name" 'Apply left a .git in the folder or the share'
elif [ "$(stat -c '%u' "$PFOLDER/src/keep.txt")" != 4242 ] || [ "$(cat "$PFOLDER/src/keep.txt")" != 'the user' ]; then fail "$name" 'the refused Apply changed the user'"'"'s file (owner or content)'
elif [ "$(stat -c '%U %a' "$PSTORE")" != 'magi 700' ]; then fail "$name" "the store is $(stat -c '%U %a' "$PSTORE"), expected magi 700"
else pass "$name"; fi
rm -rf "$PSHARE" "$PCONV" "$PSTORE"

# --- pinned ids (rulings D9, D10) -----------------------------------------------------------------------------------
# The data volume keeps numeric ids: once a new user shifted them and the agents' group became runner's. The Dockerfile pins every id
# but magi's (60001-60013); the entrypoint records them in /data/.magi-ids and, at a start, moves /data's files to the image's ids by
# name: from the record, or, with no record, from the layout used before the pinning (1001-1010) after giving the entries below
# /data/agents their group g-agents (g-magi-all until spec 2026-12-09-synthesizer-any-agent; a record that differs regroups them too).
ids_now() {
  local n
  for n in magi melchior balthasar casper installer runner synth; do echo "user:$n:$(id -u "$n" 2>/dev/null)"; done
  for n in magi melchior balthasar casper installer runner synth g-magi-all g-melchior g-balthasar g-casper g-stage g-synth g-agents; do
    echo "group:$n:$(getent group "$n" | cut -d: -f3)"
  done
}
IDS_WANT=$(printf '%s\n' "user:magi:$EXPECT_UID" user:melchior:60001 user:balthasar:60002 user:casper:60003 user:installer:60004 \
  user:runner:60005 user:synth:60011 "group:magi:$EXPECT_GID" group:melchior:60001 group:balthasar:60002 group:casper:60003 \
  group:installer:60004 group:runner:60005 group:synth:60011 group:g-magi-all:60006 group:g-melchior:60007 group:g-balthasar:60008 \
  group:g-casper:60009 group:g-stage:60010 group:g-synth:60012 group:g-agents:60013)
# The layout used before the pinning (the entrypoint assumes it with no record, when magi is 1000 and its group 1000 or outside
# 1000-60000).
ids_implicit_known=no
[ "$EXPECT_UID" = 1000 ] && { [ "$EXPECT_GID" = 1000 ] || [ "$EXPECT_GID" -lt 1000 ] || [ "$EXPECT_GID" -gt 60000 ]; } && ids_implicit_known=yes

name='the image ids are the pinned ones and match the record /data/.magi-ids'
if [ "$(ids_now)" != "$IDS_WANT" ]; then fail "$name" "the image has $(ids_now | one_line)"
elif [ ! -f /data/.magi-ids ] || [ -L /data/.magi-ids ]; then fail "$name" 'no record /data/.magi-ids after the start'
elif [ "$(stat -c '%u %a' /data/.magi-ids)" != '0 644' ]; then fail "$name" "the record is $(stat -c '%U %a' /data/.magi-ids), expected root 644"
elif [ "$(cat /data/.magi-ids)" != "$IDS_WANT" ]; then fail "$name" "the record holds $(one_line </data/.magi-ids)"
else pass "$name"; fi

# A volume from before the record, in the check's own scratch (MAGI_IDS_ROOT), never the live /data: an installed agent laid out as
# MAGI installs it (magi, dirs 2750, files 750, an npm .bin link) but with gid 1005 (g-magi-all until runner took that id: the shift
# that bit the live install), and a file of melchior's outside agents in the layout before the pinning (1001:1007).
name='a start with no id record gives the agents entries their group g-agents'
IDS_S=$(mktemp -d /var/tmp/magi-ids.XXXXXX)
chmod 755 "$IDS_S"
IDS_A=$IDS_S/agents
IDS_V=$IDS_A/check-ids/1.0.0
IDS_BIN=$IDS_V/node_modules/.bin/check-agent
mkdir -p "$IDS_V/node_modules/.bin" "$IDS_V/node_modules/check-agent"
printf '#!/bin/sh\necho "ran-as=$(id -un)"\n' >"$IDS_V/node_modules/check-agent/cli.sh"
echo x >"$IDS_V/setgid-file"
ln -s ../check-agent/cli.sh "$IDS_BIN"
chown -hR magi:1005 "$IDS_A/check-ids"
mkdir -p "$IDS_S/work"; echo x >"$IDS_S/work/melchior-file"; chown 1001:1007 "$IDS_S/work/melchior-file"
chown magi:magi "$IDS_A"; chmod 711 "$IDS_A"
find "$IDS_A/check-ids" -type d -exec chmod 2750 {} +
chmod 750 "$IDS_V/node_modules/check-agent/cli.sh"
chmod 2750 "$IDS_V/setgid-file"
# Before the start the Magi cannot run it (otherwise the next line proves nothing).
ids_denied=yes
for m in melchior balthasar casper synth; do
  setpriv --reuid="$m" --regid="$m" --init-groups -- "$IDS_BIN" >/dev/null 2>&1 && ids_denied=no
done
ids_out=$(MAGI_IDS_ROOT=$IDS_S timeout 20 /usr/local/bin/magi-entrypoint true 2>&1); ids_rc=$?
bad=
[ "$ids_rc" -eq 0 ] || bad="$bad [entrypoint exit $ids_rc: $(echo "$ids_out" | tail -n 2 | one_line)]"
[[ $ids_out == *"ids: repair of $IDS_S: regrouped"* ]] || bad="$bad [no repair line in the log: $(echo "$ids_out" | grep 'ids:' | one_line)]"
left=$(find "$IDS_A" -mindepth 1 \( ! -group g-agents -o ! -user magi \) -printf '%p %u:%g\n' 2>&1 | head -n 3)
[ -z "$left" ] || bad="$bad [not magi:g-agents: $(echo "$left" | one_line)]"
[ "$(stat -c '%U %G %a' "$IDS_A")" = 'magi magi 711' ] || bad="$bad [the agents folder itself is $(stat -c '%U %G %a' "$IDS_A")]"
for d in "$IDS_A/check-ids" "$IDS_V" "$IDS_V/node_modules" "$IDS_V/node_modules/.bin" "$IDS_V/node_modules/check-agent"; do
  [ "$(stat -c %a "$d")" = 2750 ] || bad="$bad [$d is $(stat -c %a "$d")]"
done
[ "$(stat -c %a "$IDS_V/node_modules/check-agent/cli.sh")" = 750 ] || bad="$bad [cli.sh is $(stat -c %a "$IDS_V/node_modules/check-agent/cli.sh")]"
[ "$(stat -c %a "$IDS_V/setgid-file")" = 2750 ] || bad="$bad [the setgid file lost its mode: $(stat -c %a "$IDS_V/setgid-file")]"
[ -L "$IDS_BIN" ] || bad="$bad [the .bin link is gone]"
if [ "$ids_implicit_known" = yes ]; then
  [ "$(stat -c '%U:%G' "$IDS_S/work/melchior-file")" = melchior:g-melchior ] || bad="$bad [the file of 1001:1007 is $(stat -c '%u:%g' "$IDS_S/work/melchior-file"), expected melchior:g-melchior]"
  [[ $ids_out == *'from the layout before the record: moved by name:'* ]] || bad="$bad [no move from the layout before the record in the log]"
else
  [ "$(stat -c '%u:%g' "$IDS_S/work/melchior-file")" = 1001:1007 ] || bad="$bad [magi is $EXPECT_UID:$EXPECT_GID, the old layout is unknown, yet the file of 1001:1007 was moved]"
fi
if [ ! -f "$IDS_S/.magi-ids" ] || [ "$(stat -c '%u %a' "$IDS_S/.magi-ids")" != '0 644' ] || [ "$(cat "$IDS_S/.magi-ids")" != "$IDS_WANT" ]; then
  bad="$bad [the scratch record is missing or wrong: $(stat -c '%U %a' "$IDS_S/.magi-ids" 2>&1 | one_line)]"
fi
if [ -n "$bad" ]; then fail "$name" "$bad"; else pass "$name"; fi

name="the Magi and synth can run an installed agent's bin"
bad=
[ "$ids_denied" = yes ] || bad="$bad [a Magus or synth could run it before the repair: the check proves nothing]"
for m in melchior balthasar casper synth; do
  o=$(setpriv --reuid="$m" --regid="$m" --init-groups -- "$IDS_BIN" 2>&1)
  [ "$o" = "ran-as=$m" ] || bad="$bad [$m: $(echo "$o" | one_line)]"
done
# The live installs too (only tested for the run bit, never run): the first .bin entry of each installed version.
ids_real=0
for b in /data/agents/*/*/node_modules/.bin; do
  [ -d "$b" ] || continue
  e=$(find "$b" -mindepth 1 -maxdepth 1 | head -n 1)
  [ -n "$e" ] || continue
  ids_real=$((ids_real + 1))
  for m in melchior balthasar casper synth; do
    setpriv --reuid="$m" --regid="$m" --init-groups -- test -x "$e" || bad="$bad [$m cannot run $e]"
  done
done
if [ -n "$bad" ]; then fail "$name" "$bad"; else pass "$name"; fi
echo "INFO the Magi and synth can run an installed agent's bin: $ids_real installed version(s) in /data/agents tested besides the scratch one"
rm -rf "$IDS_S"

# A volume recorded in another layout, in the check's own scratch: the round-1 pinning (1001-1010), with g-melchior and g-balthasar
# recorded swapped onto each other's pinned ids (60008, 60007), so that one name's old id is another's new one and nothing may merge.
# When magi's own ids fall in 1001-1010 the old layout is taken 1000 higher (2001-2010), so that it never shares an id with magi.
B=1000
for id in "$EXPECT_UID" "$EXPECT_GID"; do [ "$id" -ge 1001 ] && [ "$id" -le 1010 ] && B=2000; done
name='a start with an id record in another layout moves the files by name'
IDS_R=$(mktemp -d /var/tmp/magi-ids.XXXXXX)
chmod 755 "$IDS_R"
IDS_T=$(mktemp /var/tmp/magi-ids-target.XXXXXX); chown root:root "$IDS_T"; chmod 600 "$IDS_T"
printf '%s\n' "user:magi:$EXPECT_UID" "user:melchior:$((B + 1))" "user:balthasar:$((B + 2))" "user:casper:$((B + 3))" \
  "user:installer:$((B + 4))" "user:runner:$((B + 5))" "group:magi:$EXPECT_GID" "group:melchior:$((B + 1))" "group:balthasar:$((B + 2))" \
  "group:casper:$((B + 3))" "group:installer:$((B + 4))" "group:runner:$((B + 5))" "group:g-magi-all:$((B + 6))" group:g-melchior:60008 \
  group:g-balthasar:60007 "group:g-casper:$((B + 9))" "group:g-stage:$((B + 10))" >"$IDS_R/.magi-ids"
chown root:root "$IDS_R/.magi-ids"; chmod 644 "$IDS_R/.magi-ids"
mkdir -p "$IDS_R/agents/check-a" "$IDS_R/work/d-runner"
echo x >"$IDS_R/agents/check-a/f"; chown -R magi:$((B + 6)) "$IDS_R/agents/check-a"
for f in m mg shared i gm gb sg; do echo x >"$IDS_R/work/$f"; done
chown $((B + 1)):$((B + 1)) "$IDS_R/work/m"; chown $((B + 1)):60008 "$IDS_R/work/mg"; chown magi:$((B + 6)) "$IDS_R/work/shared"
chown $((B + 4)):$((B + 10)) "$IDS_R/work/i"; chown magi:60008 "$IDS_R/work/gm"; chown magi:60007 "$IDS_R/work/gb"
chown -h $((B + 5)):$((B + 5)) "$IDS_R/work/d-runner"; chown $((B + 3)):$((B + 9)) "$IDS_R/work/sg"; chmod 2750 "$IDS_R/work/sg"
ln -s "$IDS_T" "$IDS_R/work/link"; chown -h $((B + 2)):$((B + 2)) "$IDS_R/work/link"
ids_out=$(MAGI_IDS_ROOT=$IDS_R timeout 20 /usr/local/bin/magi-entrypoint true 2>&1); ids_rc=$?
bad=
[ "$ids_rc" -eq 0 ] || bad="$bad [entrypoint exit $ids_rc: $(echo "$ids_out" | tail -n 2 | one_line)]"
[[ $ids_out == *"ids: remap of $IDS_R: moved by name:"* ]] || bad="$bad [no remap line in the log: $(echo "$ids_out" | grep 'ids:' | one_line)]"
for e in m:melchior:melchior mg:melchior:g-melchior shared:magi:g-magi-all i:installer:g-stage gm:magi:g-melchior gb:magi:g-balthasar \
  d-runner:runner:runner sg:casper:g-casper link:balthasar:balthasar; do
  f=$IDS_R/work/${e%%:*} want=${e#*:}
  [ "$(stat -c '%U:%G' "$f" 2>&1)" = "$want" ] || bad="$bad [${e%%:*} is $(stat -c '%u:%g' "$f" 2>&1), expected $want]"
done
[ "$(stat -c %a "$IDS_R/work/sg")" = 2750 ] || bad="$bad [the setgid file lost its mode: $(stat -c %a "$IDS_R/work/sg")]"
# Spec 2026-12-09-synthesizer-any-agent: an installed agent recorded in g-magi-all ends in g-agents (the Magi and synth run it).
for f in "$IDS_R/agents/check-a" "$IDS_R/agents/check-a/f"; do
  [ "$(stat -c '%U:%G' "$f" 2>&1)" = magi:g-agents ] || bad="$bad [$f is $(stat -c '%u:%g' "$f" 2>&1), expected magi:g-agents]"
done
[ "$(stat -c '%U:%G %a' "$IDS_T")" = 'root:root 600' ] || bad="$bad [the link's target changed: $(stat -c '%U:%G %a' "$IDS_T")]"
if [ "$(stat -c '%u %a' "$IDS_R/.magi-ids")" != '0 644' ] || [ "$(cat "$IDS_R/.magi-ids")" != "$IDS_WANT" ]; then
  bad="$bad [the record was not rewritten: $(one_line <"$IDS_R/.magi-ids")]"
fi
if [ -n "$bad" ]; then fail "$name" "$bad"; else pass "$name"; fi
rm -rf "$IDS_R" "$IDS_T"

# --- the Synthesizer's user (spec 2026-12-09-synthesizer-any-agent) -----------------------------------------------------
# The Synthesizer runs its agent as synth through sudo + magi-launch, with only that agent's key in its environment. synth is in
# g-agents (it runs the installed agents) and g-synth (its run folders under /data/synth), and nothing else: it reads no key file, no
# MAGI data (work, uploads, the shared uploads of g-magi-all, models) and no Magus copy.

name='synth is its own user, in g-agents and g-synth only (no Magus group, not g-magi-all)'
if ! id synth >/dev/null 2>&1; then fail "$name" 'no user synth'
else
  groups_synth=$(id -Gn synth | tr ' ' '\n' | sort | tr '\n' ' ')
  if [ "$(id -u synth)" != 60011 ] || [ "$groups_synth" != 'g-agents g-synth synth ' ]; then fail "$name" "synth is $(id -u synth), groups: $groups_synth"
  elif [ "$(id -Gn magi | tr ' ' '\n' | grep -cx 'g-synth\|g-agents')" -ne 2 ]; then fail "$name" "magi is not in g-synth and g-agents: $(id -Gn magi)"
  else pass "$name"; fi
fi

SYN_AGENT=/data/agents/check-synth
SYN_RUN=/data/synth/check-run
SYN_UP=/data/uploads/check-synth/shared
mkdir -p "$SYN_AGENT" "$SYN_RUN" "$SYN_UP"
cat >"$SYN_AGENT/agent.sh" <<'AGENT'
#!/bin/bash
echo "whoami=$(whoami)"
echo "keyhash=$(printf %s "${CODEX_API_KEY:-}" | sha256sum | cut -d' ' -f1)"
echo "other=${ANTHROPIC_API_KEY:-<none>}"
touch "$PWD/by-synth" 2>/dev/null && echo "run_dir=writable" || echo "run_dir=BLOCKED"
reach=
for f in "$@"; do cat "$f" >/dev/null 2>&1 && reach="$reach read:$f"; done
for d in /srv/magi-host /srv/magi-host/keys /srv/magi-host/share /data/work /data/uploads /data/uploads/check-synth/shared /data/models/melchior /home/magi /home/melchior /run/magi-secrets /data/agents /data/staging /data/services; do
  ls -A "$d" >/dev/null 2>&1 && reach="$reach list:$d"
done
echo "reach=${reach:-none}"
sudo -n -l >/dev/null 2>&1 && echo "synth_sudo=HAS" || echo "synth_sudo=none"
exit 0
AGENT
echo secret-upload >"$SYN_UP/f"
chown -R magi:g-agents "$SYN_AGENT"; chmod 2750 "$SYN_AGENT"; chmod 750 "$SYN_AGENT/agent.sh"
chown -R magi:g-magi-all /data/uploads/check-synth; chmod 711 /data/uploads/check-synth; chmod 2750 "$SYN_UP"; chmod 640 "$SYN_UP/f"
chown magi:g-synth "$SYN_RUN"; chmod 2770 "$SYN_RUN"
# A Magus copy: the first file of a Magus clone or config folder, when any exists (the work folder checks above remove their own).
SYN_COPY=$(find /data/work -mindepth 3 -maxdepth 4 -type f 2>/dev/null | head -n 1)
# shellcheck disable=SC2016
syn_launch='cd "$1" && shift && CODEX_API_KEY=check-synth-key ANTHROPIC_API_KEY=not-passed sudo -n -u synth --preserve-env=CODEX_API_KEY,PATH /usr/local/bin/magi-launch /data/agents/check-synth/agent.sh "$@"'
syn_out=$(as_magi bash -c "$syn_launch" _ "$SYN_RUN" "$KEY_FILE" /run/magi-secrets/pg-password "$SYN_UP/f" ${SYN_COPY:+"$SYN_COPY"} 2>&1)
syn_got() { echo "$syn_out" | sed -n "s/^$1=//p" | head -n 1; }

name='synth runs an installed agent through magi-launch, with only the key it is given, in its own run folder'
if [ "$(syn_got whoami)" != synth ]; then fail "$name" "agent did not run as synth: $(echo "$syn_out" | one_line)"
elif [ "$(syn_got keyhash)" != "$(printf %s check-synth-key | sha)" ]; then fail "$name" 'the agent did not see its key'
elif [ "$(syn_got other)" != '<none>' ]; then fail "$name" 'a variable not named in --preserve-env reached the agent'
elif [ "$(syn_got run_dir)" != writable ]; then fail "$name" 'synth cannot write in its run folder'
else pass "$name"; fi

name='synth reads no key file, no MAGI data and no Magus copy, and has no sudo'
if [ "$(syn_got whoami)" != synth ]; then fail "$name" "the allowed start does not work: $(echo "$syn_out" | one_line)"
elif [ "$(syn_got reach)" != none ]; then fail "$name" "synth reached:$(syn_got reach)"
elif [ "$(syn_got synth_sudo)" != none ]; then fail "$name" 'synth has sudo'
else pass "$name"; fi
echo "INFO synth and a Magus copy: ${SYN_COPY:-no Magus file under /data/work to try}"

name='no Magus, installer or runner can enter /data/synth'
reach=
for u in melchior balthasar casper installer runner; do
  setpriv --reuid=$u --regid=$u --init-groups ls -A /data/synth >/dev/null 2>&1 && reach="$reach $u:list"
  setpriv --reuid=$u --regid=$u --init-groups ls -A "$SYN_RUN" >/dev/null 2>&1 && reach="$reach $u:run"
done
if [ -z "$reach" ]; then pass "$name"; else fail "$name" "reached:$reach"; fi

name='magi cannot run another command as synth, nor launch outside /data/agents'
o1=$(as_magi sudo -n -u synth /bin/id 2>&1); r1=$?
o2=$(as_magi sudo -n -u synth /usr/local/bin/magi-launch /bin/bash -c id 2>&1); r2=$?
if [ "$(syn_got whoami)" != synth ]; then fail "$name" 'the allowed start does not work either'
elif [ $r1 -ne 0 ] && [[ $o1 != *uid=* ]] && [ $r2 -ne 0 ] && [[ $o2 == *refused* ]]; then pass "$name"
else fail "$name" "id: exit $r1 $(echo "$o1" | one_line); bash: exit $r2 $(echo "$o2" | one_line)"; fi

name="magi-reap as synth ends synth's processes and nobody else's"
setsid -f setpriv --reuid=synth --regid=synth --init-groups -- bash -c 'exec -a check-synth-stray sleep 600' </dev/null >/dev/null 2>&1
setsid -f setpriv --reuid=melchior --regid=melchior --init-groups -- bash -c 'exec -a check-synth-other sleep 600' </dev/null >/dev/null 2>&1
sleep 0.3
if ! pgrep -u synth -f check-synth-stray >/dev/null; then fail "$name" 'the synth process never started (the check proves nothing)'
else
  o=$(as_magi sudo -n -u synth /usr/local/bin/magi-reap 2>&1); r=$?
  sleep 0.3
  if [ $r -ne 0 ]; then fail "$name" "exit $r: $(echo "$o" | one_line)"
  elif pgrep -u synth -f check-synth-stray >/dev/null; then fail "$name" 'the synth process is still alive'
  elif ! pgrep -u melchior -f check-synth-other >/dev/null; then fail "$name" "melchior's process was killed too"
  else pass "$name"; fi
fi
pkill -KILL -f check-synth-stray 2>/dev/null; pkill -KILL -f check-synth-other 2>/dev/null
rm -rf "$SYN_AGENT" "$SYN_RUN" /data/uploads/check-synth

# --- later tasks append their lines above this one ------------------------------------------------------------------

[ "$FAILS" -eq 0 ] || { echo "$FAILS check(s) failed"; exit 1; }
echo 'all checks passed'
