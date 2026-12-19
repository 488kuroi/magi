#!/bin/bash
# magi-entrypoint: starts as root only to set up, then runs the MAGI server as `magi`.
#   magi-entrypoint init   one-shot (compose service `init`): creates the Postgres password file when there is none and
#                          pg-data holds no database. With a database and no file it stops: it never makes a new password
#                          over an existing database.
#   magi-entrypoint        fixes owners and modes of /data and /srv/magi-host, checks the password file, then execs the
#                          server as magi (any arguments replace the server command, still as magi).
set -euo pipefail

PW_FILE=${MAGI_DATABASE_PASSWORD_FILE:-/run/magi-secrets/pg-password}
PG_DATA=${MAGI_PG_DATA:-/pg-data}

die() { echo "$*" >&2; exit 1; }
missing() { die "database password file missing: $PW_FILE"$'\n'"(pg-data already holds a database: restore the file, or remove the pg-data volume to start fresh)"; }

[ "$(id -u)" = 0 ] || die 'magi-entrypoint must start as root; it drops to magi by itself'
# MAGI never runs as root (final review I3): an image built with MAGI_UID or MAGI_GID 0 is refused (the Dockerfile refuses it too).
[ "$(id -u magi)" != 0 ] && [ "$(id -g magi)" != 0 ] \
  || die "refusing to start: the magi user has id 0 (root); rebuild with MAGI_UID and MAGI_GID set to the ids of the user who owns the share, never root's (docker/README.md)"

if [ "${1:-}" = init ]; then
  [ -d "$PG_DATA" ] || die "pg-data is not mounted at $PG_DATA"
  dir=$(dirname "$PW_FILE")
  if [ ! -s "$PW_FILE" ]; then
    [ -z "$(ls -A "$PG_DATA")" ] || missing
    mkdir -p "$dir"
    umask 077
    tmp="$PW_FILE.tmp.$$"
    node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))' >"$tmp"
    mv "$tmp" "$PW_FILE"
    echo "init: generated the database password file $PW_FILE"
  fi
  # Only magi reads it (the postgres service copies it as root at its start). The folder is magi's: a link planted there would
  # make the root chown/chmod below act on its target, so a link is refused and chown never follows one.
  [ ! -L "$PW_FILE" ] || die "refusing: $PW_FILE is a symbolic link"
  chown -h magi:magi "$dir" "$PW_FILE"
  chmod 700 "$dir"
  chmod 600 "$PW_FILE"
  exit 0
fi

[ -s "$PW_FILE" ] || die "database password file missing: $PW_FILE"

# MAGI's data: agents readable by the Magi, never writable; the rest magi's. Later tasks refine work/uploads/staging.
# /data is magi's, so magi can put a link where a folder is expected: this root set-up would then chown/chmod the link's target
# (root at the next start). A link is refused, and chown never follows one. Nothing runs as magi while this runs.
for p in /data /data/agents /data/work /data/uploads /data/staging /data/services /data/models /data/models/melchior /data/synth; do
  [ ! -L "$p" ] || die "refusing to start: $p is a symbolic link (MAGI expects a folder there)"
done
# MAGI's start (the server command, no arguments; the container's start: no process of a Magus or of installer exists yet). find
# never follows a link and -delete removes a link itself, never its target; -xdev stays on that file system.
if [ $# -eq 0 ]; then
  # Each Magus's home starts empty: a .bashrc, .gitconfig or .npmrc a Magus left in one Conversation would otherwise shape its later
  # ones, under another agent and key too. synth's too (spec 2026-12-09-synthesizer-any-agent), and what a Synthesizer run left in
  # /data/synth (a session cut by the stop).
  for m in melchior balthasar casper synth; do
    h=/home/$m
    [ -d "$h" ] && [ ! -L "$h" ] || die "refusing to start: $h is missing or a symbolic link"
    find "$h" -xdev -mindepth 1 -delete 2>/dev/null || true
  done
  # No install survives a restart: what one left in staging (a killed install, an older layout) would make MAGI refuse that agent.
  [ ! -d /data/staging ] || find /data/staging -xdev -mindepth 1 -delete 2>/dev/null || true
  [ ! -d /data/synth ] || find /data/synth -xdev -mindepth 1 -delete 2>/dev/null || true
fi
mkdir -p /data/agents /data/work /data/uploads /data/staging

# The image's user and group ids (rulings D9, D10). The data volume keeps numeric ids, and they once shifted when a user was added (the
# agents' group became runner's): the Dockerfile now pins them, and this records them in <root>/.magi-ids (root's, 644). At a start
# whose record differs, every file of <root> is moved from its recorded id to the image's id of the same name. With no record (a
# volume from before, ruling D10), the entries below <root>/agents first get back their group g-magi-all (the tree that shift broke),
# then every file is moved from the layout the image used until the ids were pinned to the pinned one, by name. <root> is /data;
# MAGI_IDS_ROOT points it elsewhere only for check.sh's scratch. find never follows a link, chown/chgrp -h never write through one,
# and -xdev stays on that file system (pg-data is never walked). Nothing runs as magi or as a Magus while this runs. Root's chown
# clears a file's setuid/setgid bits: they are put back, so modes are kept.
IDS_ROOT=${MAGI_IDS_ROOT:-/data}
case $IDS_ROOT in /*) ;; *) die "MAGI_IDS_ROOT must be an absolute path, got \"$IDS_ROOT\"" ;; esac
[ -d "$IDS_ROOT" ] && [ ! -L "$IDS_ROOT" ] || die "refusing to start: $IDS_ROOT is missing or a symbolic link"
IDS_RECORD=$IDS_ROOT/.magi-ids
ids_layout() {
  local n i
  for n in magi melchior balthasar casper installer runner synth; do
    i=$(id -u "$n" 2>/dev/null) || i=; printf 'user:%s:%s\n' "$n" "$i"
  done
  for n in magi melchior balthasar casper installer runner synth g-magi-all g-melchior g-balthasar g-casper g-stage g-synth g-agents; do
    i=$(getent group "$n" 2>/dev/null | cut -d: -f3) || i=; printf 'group:%s:%s\n' "$n" "$i"
  done
}
IDS_LAYOUT=$(ids_layout)
! grep -qvE '^(user|group):[a-z][a-z-]*:[0-9]+$' <<<"$IDS_LAYOUT" || die "the image lacks a user or group MAGI needs (rebuild the image): $(tr '\n' ' ' <<<"$IDS_LAYOUT")"
# ids_walk <dir> <find expression…>: every entry of <dir> (itself included), never pg-data.
ids_walk() { local d=$1; shift; find "$d" -xdev -path "$PG_DATA" -prune -o "$@"; }
# The setuid/setgid files of <dir> (mode, path), so that they can be put back after a chown.
IDS_SETID=()
ids_save_setid() {
  local m p
  IDS_SETID=()
  while IFS= read -r -d '' m && IFS= read -r -d '' p; do IDS_SETID+=("$m" "$p"); done \
    < <(ids_walk "$1" ! -type d ! -type l -perm /6000 -printf '%m\0%p\0' 2>/dev/null)
}
ids_restore_setid() {
  local i
  for ((i = 0; i < ${#IDS_SETID[@]}; i += 2)); do
    [ -L "${IDS_SETID[i+1]}" ] || chmod "${IDS_SETID[i]}" -- "${IDS_SETID[i+1]}" || return 1
  done
}
# ids_remap <recorded layout>: moves every file from its recorded id to the image's id of the same name. In two passes, through a
# temporary id per change (old -> temporary -> new), so an id that is both one name's old id and another's new one is never merged.
# The temporary ids follow the record's order: a start killed between the passes is finished by the next one. Prints what it moved.
ids_remap() {
  local kind name old new key t t0=61000 i done_list=
  local -A new_of=() old_seen=() old_conflict=()
  local -a pairs=()
  while IFS=: read -r kind name new; do new_of[$kind:$name]=$new; done <<<"$IDS_LAYOUT"
  # An id recorded for two names that now differ is ambiguous: such files are left as they are.
  while IFS=: read -r kind name old; do
    [[ $kind =~ ^(user|group)$ && $name =~ ^[a-z][a-z-]*$ && $old =~ ^[1-9][0-9]{0,9}$ ]] || continue
    new=${new_of[$kind:$name]:-}
    [ -n "$new" ] || continue
    key=$kind:$old
    if [ -n "${old_seen[$key]:-}" ] && [ "${old_seen[$key]}" != "$new" ]; then old_conflict[$key]=1; fi
    old_seen[$key]=$new
  done <<<"$1"
  while IFS=: read -r kind name old; do
    [[ $kind =~ ^(user|group)$ && $name =~ ^[a-z][a-z-]*$ && $old =~ ^[1-9][0-9]{0,9}$ ]] || continue
    new=${new_of[$kind:$name]:-}
    [ -n "$new" ] && [ "$new" != "$old" ] || continue
    if [ -n "${old_conflict[$kind:$old]:-}" ]; then done_list+=" $kind $name $old->$new skipped (id recorded for two names);"; continue; fi
    # The temporary id: below 65536 (a user namespace, as in rootless Docker or Podman, maps no more), used by no account and by no
    # recorded or image id. The choice depends only on the record and the image, so a later start picks the same one.
    t=$((t0 + 1))
    while getent passwd "$t" >/dev/null 2>&1 || getent group "$t" >/dev/null 2>&1 || [ -n "${old_seen[$kind:$t]:-}" ] \
      || grep -q ":$t\$" <<<"$IDS_LAYOUT" || [ "$t" -ge 65000 ]; do
      t=$((t + 1)); [ "$t" -lt 65000 ] || { echo "no free temporary id"; return 1; }
    done
    t0=$t
    pairs+=("$kind" "$old" "$t" "$new")
    done_list+=" $kind $name $old->$new;"
  done <<<"$1"
  [ ${#pairs[@]} -gt 0 ] || { echo "nothing to move"; return 0; }
  ids_save_setid "$IDS_ROOT"
  # One walk per pass and kind (the walk grows with /data): ( -uid A -exec … ) -o ( -uid B -exec … ) …; a file has one uid and one gid.
  local pass from to k test cmd
  local -a expr
  for pass in 1 2; do
    for k in user group; do
      expr=()
      if [ $k = user ]; then test=-uid cmd=chown; else test=-gid cmd=chgrp; fi
      for ((i = 0; i < ${#pairs[@]}; i += 4)); do
        [ "${pairs[i]}" = $k ] || continue
        if [ $pass = 1 ]; then from=${pairs[i+1]} to=${pairs[i+2]}; else from=${pairs[i+2]} to=${pairs[i+3]}; fi
        [ ${#expr[@]} -eq 0 ] || expr+=(-o)
        expr+=(\( "$test" "$from" -exec "$cmd" -h "$to" {} + \))
      done
      [ ${#expr[@]} -eq 0 ] || ids_walk "$IDS_ROOT" \( "${expr[@]}" \) || { echo "$cmd failed (pass $pass)"; return 1; }
    done
  done
  ids_restore_setid || { echo "restoring setuid/setgid bits failed"; return 1; }
  echo "moved by name:$done_list"
}
# ids_repair_agents: the entries below <root>/agents (not the folder itself) get group g-agents (spec 2026-12-09-synthesizer-any-agent:
# the Magi and synth run the agents; until then they were g-magi-all, which also opens the shared uploads); owners and modes stay.
# Run whenever the record differs from the image (so once on a volume from before g-agents) and with no record.
ids_repair_agents() {
  local a=$IDS_ROOT/agents g n
  [ -d "$a" ] && [ ! -L "$a" ] || { echo "no agents folder"; return 0; }
  g=$(getent group g-agents | cut -d: -f3)
  n=$(find "$a" -xdev -mindepth 1 ! -gid "$g" -printf . 2>/dev/null | wc -c)
  ids_save_setid "$a"
  find "$a" -xdev -mindepth 1 ! -gid "$g" -exec chgrp -h "$g" {} + || { echo "chgrp failed"; return 1; }
  ids_restore_setid || { echo "restoring setuid/setgid bits failed"; return 1; }
  echo "regrouped $n entries below $a to g-agents ($g)"
}
# The layout of the images before the ids were pinned (users made in order with implicit ids, after magi). It is known only when magi
# was 1000 and its group 1000 or outside 1000-60000 (useradd and groupadd then started at 1001): with other ids the old ids depended on
# them, and a wrong guess would hand one Magus's files to another, so nothing is moved then. magi is listed with its current ids, so an
# old id that is magi's is never moved.
ids_implicit() {
  local u g
  u=$(id -u magi) g=$(id -g magi)
  [ "$u" = 1000 ] && { [ "$g" = 1000 ] || [ "$g" -lt 1000 ] || [ "$g" -gt 60000 ]; } || return 1
  printf '%s\n' "user:magi:$u" user:melchior:1001 user:balthasar:1002 user:casper:1003 user:installer:1004 user:runner:1005 \
    "group:magi:$g" group:melchior:1001 group:balthasar:1002 group:casper:1003 group:installer:1004 group:runner:1005 \
    group:g-magi-all:1006 group:g-melchior:1007 group:g-balthasar:1008 group:g-casper:1009 group:g-stage:1010
}
ids_write_record() {
  local t
  t=$(mktemp "$IDS_ROOT/.magi-ids.XXXXXX") || return 1
  if printf '%s\n' "$IDS_LAYOUT" >"$t" && chown root:root "$t" && chmod 644 "$t" && mv -fT "$t" "$IDS_RECORD"; then return 0; fi
  rm -f "$t"; return 1
}
# The record counts only when root wrote it: /data is magi's, so magi could put its own file (or a link) there.
ids_recorded=
ids_trusted=no
if [ -f "$IDS_RECORD" ] && [ ! -L "$IDS_RECORD" ] && [ "$(stat -c %u "$IDS_RECORD")" = 0 ]; then
  ids_trusted=yes
  ids_recorded=$(head -c 8192 "$IDS_RECORD")
fi
if [ "$ids_trusted" = yes ] && [ "$ids_recorded" = "$IDS_LAYOUT" ]; then :
else
  ids_rc=0
  if [ "$ids_trusted" = yes ]; then
    what=remap; ids_out=$(ids_remap "$ids_recorded") || ids_rc=$?
    if [ $ids_rc -eq 0 ]; then ids_out2=$(ids_repair_agents) || ids_rc=$?; ids_out="$ids_out; $ids_out2"; fi
  else
    what=repair
    { [ -e "$IDS_RECORD" ] || [ -L "$IDS_RECORD" ]; } && what="repair (the id record was not root's file and was ignored)"
    ids_out=$(ids_repair_agents) || ids_rc=$?
    if [ $ids_rc -eq 0 ]; then
      if ids_old=$(ids_implicit); then
        ids_out2=$(ids_remap "$ids_old") || ids_rc=$?
        ids_out="$ids_out; from the layout before the record: $ids_out2"
      else
        ids_out="$ids_out; the layout before the record is not known for magi $(id -u magi):$(id -g magi), so no other id was moved"
      fi
    fi
  fi
  if [ $ids_rc -ne 0 ]; then
    echo "magi-entrypoint: ids: the $what of $IDS_ROOT failed ($ids_out); the record is left as it was, the next start tries again" >&2
  elif ! ids_write_record; then
    echo "magi-entrypoint: ids: $what of $IDS_ROOT: $ids_out; but writing $IDS_RECORD failed (the next start does it again)" >&2
  else
    echo "magi-entrypoint: ids: $what of $IDS_ROOT: $ids_out; recorded the image's ids in $IDS_RECORD" >&2
  fi
fi

# The server runs with umask 007 (below), so nothing it makes is open to others. Data written before that (umask 022) loses its bits
# for others here, as magi (it owns it: nothing runs as root over a tree magi can change). The agents stay readable.
# The walk grows with the data, so it runs once per image version (Dockerfile: image-version), recorded in a marker magi writes
# (magi can only skip a sweep of its own files with it). A marker that is a link or not a file is ignored.
SWEEP_MARK=/data/.magi-swept
image_version=$(cat /usr/local/lib/magi/image-version 2>/dev/null || true)
swept=
[ -f "$SWEEP_MARK" ] && [ ! -L "$SWEEP_MARK" ] && swept=$(head -c 200 "$SWEEP_MARK" 2>/dev/null || true)
if [ -z "$image_version" ] || [ "$swept" != "$image_version" ]; then
  setpriv --reuid=magi --regid=magi --init-groups -- find /data -xdev -mindepth 1 -path /data/agents -prune -o -user magi ! -type l -perm /o=rwx \
    -exec chmod o-rwx {} + 2>/dev/null || true
  [ -z "$image_version" ] || setpriv --reuid=magi --regid=magi --init-groups -- /bin/sh -c 'umask 007; rm -f "$2"; printf "%s" "$1" >"$2"' _ \
    "$image_version" "$SWEEP_MARK" 2>/dev/null || true
fi
chown -h magi:magi /data /data/agents /data/work /data/uploads
# 711: a Magus passes through to the folder MAGI opened for it (runtime/owner.ts), and can list none of these.
chmod 711 /data /data/work /data/uploads /data/agents
# Installs run as installer in /data/staging/<id>/<version> (server/src/agents/install.ts, docker/magi-install): group g-stage =
# magi + installer, setgid so what either makes keeps the group. 2750: installer passes through but creates nothing here (nor in
# staging/<id>, which MAGI makes 2750), so it cannot plant a link where MAGI resolves a path (review C1); only <version> and
# .home-<version> are writable for it. installer reaches nothing else under /data.
chown -h magi:g-stage /data/staging
chmod 2750 /data/staging
# The model listing runs as melchior (ruling 2): its folders go here, handed to melchior's group g-melchior (setgid: what MAGI and
# melchior make inside keeps it); no other Magus can enter. Sticky (3770): melchior can add its own entries here but cannot rename or
# remove MAGI's, so it cannot swap a folder MAGI is handing over for a link (review C1, re-review round 1).
mkdir -p /data/models/melchior
chown -h magi:magi /data/models
chmod 711 /data/models
chown -h magi:g-melchior /data/models/melchior
chmod 3770 /data/models/melchior
# Merged services run as runner from /data/services/<conv>/<name> (docker/magi-serve). runner owns this folder and nothing else under
# /data; 711: magi passes through (it never needs to list it), and nobody else can list the Conversations' services.
mkdir -p /data/services
chown -h runner:runner /data/services
chmod 711 /data/services
# The Synthesizer's run folders (spec 2026-12-09-synthesizer-any-agent, server/src/runtime/synthesizer.ts synthFolders): MAGI makes one per
# merge here and hands it to g-synth (magi + synth, setgid). Sticky (3770): synth cannot rename or remove MAGI's run folders. No other
# user (no Magus, installer, runner) can enter.
mkdir -p /data/synth
chown -h magi:g-synth /data/synth
chmod 3770 /data/synth

# Gemini's system settings, one file per Magus (GEMINI_CLI_SYSTEM_SETTINGS_PATH, server/src/agents/files.ts isolationFor): the layer
# Gemini merges last, above the worktree's own .gemini/settings.json. Gemini loads it only when the file and every folder above it are
# root's and not group/other writable (research/2026-12-02-gemini-project-file.md), so neither magi nor a Magus can change it. The text
# is the image's copy, the same for every Conversation. Nothing but root writes under /etc; links are still refused and never followed.
GEMINI_SYS_SRC=/usr/local/lib/magi/gemini-system-settings.json
[ -f "$GEMINI_SYS_SRC" ] && [ ! -L "$GEMINI_SYS_SRC" ] || die "missing $GEMINI_SYS_SRC (rebuild the image)"
for p in /etc/magi /etc/magi/gemini; do
  [ ! -L "$p" ] || die "refusing to start: $p is a symbolic link (MAGI expects a folder there)"
  mkdir -p "$p"
  chown -h root:root "$p"
  chmod 755 "$p"
done
# synth too: a Synthesizer on Gemini (spec 2026-12-09-synthesizer-any-agent) gets the same system layer.
for m in melchior balthasar casper synth; do
  d=/etc/magi/gemini/$m
  f=$d/system-settings.json
  [ ! -L "$d" ] || die "refusing to start: $d is a symbolic link (MAGI expects a folder there)"
  mkdir -p "$d"
  chown -h root:root "$d"
  chmod 755 "$d"
  [ ! -L "$f" ] || die "refusing to start: $f is a symbolic link"
  [ ! -e "$f" ] || [ -f "$f" ] || die "refusing to start: $f is not a regular file"
  # A new file renamed over the name: whatever stood there is replaced, never written through.
  rm -f "$f.tmp"
  install -o root -g root -m 644 -T "$GEMINI_SYS_SRC" "$f.tmp"
  mv -fT "$f.tmp" "$f"
done

# The host share and the keys sit under a directory only magi can open; the block is this directory, not the host's bits.
mkdir -p /srv/magi-host
chown -h magi:magi /srv/magi-host
chmod 700 /srv/magi-host

# D-08 (rulings D08a-D08c): the Magi, installer, runner and synth may not open a TCP connection to MAGI's web port, towards ANY destination
# (review I-1: not only this container's own addresses. On Docker Desktop host.docker.internal, or the bridge gateway, forwards the
# published port back into this container, and that traffic does not arrive as LOCAL; the Host header is the client's to choose). Both
# the port inside the container (MAGI_PORT, 5175 in compose) and the host-side published port (MAGI_PUBLISHED_PORT, set by compose from
# docker/.env's MAGI_PORT) when it differs. A Magus thus cannot reach any outside service on those ports either: harmless.
# So a flooding Magus cannot delay or refuse the user's login. They reach MAGI only through /mcp, on its own port (MAGI_MCP_PORT,
# 127.0.0.1, never published), which stays open. magi and root are not matched.
# Needs NET_ADMIN on the container (compose.yaml); MAGI itself never holds it (setpriv below drops every capability with root). The
# rules are added once (-C before -A), IPv4 and IPv6. Where they cannot be applied (no NET_ADMIN, a kernel without the owner match:
# Docker Desktop's LinuxKit may lack it), MAGI starts anyway and says so in one line (D08c): the login gate and the /mcp token stay
# the boundary.
WEB_PORT=${MAGI_PORT:-5175}
WEB_PORTS=$WEB_PORT
case ${MAGI_PUBLISHED_PORT:-} in
  '') ;;
  *[!0-9]*) die "MAGI_PUBLISHED_PORT must be a port number, got \"$MAGI_PUBLISHED_PORT\"" ;;
  *) [ "$MAGI_PUBLISHED_PORT" = "$WEB_PORT" ] || WEB_PORTS="$WEB_PORT $MAGI_PUBLISHED_PORT" ;;
esac
web_block_err=
# block_web_port <iptables command>: adds the rules with that command; on failure sets web_block_err and returns 1.
block_web_port() {
  local cmd=$1 u uid out port
  for u in melchior balthasar casper installer runner synth; do
    uid=$(id -u "$u" 2>/dev/null) || { web_block_err="no user $u"; return 1; }
    [ "$uid" != "$(id -u magi)" ] && [ "$uid" != 0 ] || { web_block_err="$u has the uid of magi or root ($uid)"; return 1; }
    for port in $WEB_PORTS; do
      local rule=(OUTPUT -p tcp --dport "$port" -m owner --uid-owner "$uid" -j REJECT --reject-with tcp-reset)
      "$cmd" -w 5 -C "${rule[@]}" >/dev/null 2>&1 && continue
      out=$("$cmd" -w 5 -A "${rule[@]}" 2>&1) || { web_block_err="$cmd: $(echo "$out" | tail -n 1)"; return 1; }
    done
  done
}
# The family's command (nft first, then legacy: either backend may be the one this kernel has); "absent" when neither exists.
block_family() {
  local c tried=
  for c in "$@"; do
    command -v "$c" >/dev/null 2>&1 || continue
    tried=yes
    block_web_port "$c" && return 0
  done
  [ -n "$tried" ] || web_block_err="$1 not installed"
  return 1
}
if ! block_family iptables iptables-legacy; then
  echo "magi-entrypoint: could not close the web port(s) $WEB_PORTS to the Magi ($web_block_err); MAGI starts without this layer, the login and the /mcp token stay the boundary (D-08)" >&2
# IPv6 too (ip6tables when present). A failure matters only where the container has IPv6 addresses (Docker's default networks have
# none, and the server listens on IPv4); /proc files report size 0, so its content is read.
elif ! block_family ip6tables ip6tables-legacy && grep -q . /proc/net/if_inet6 2>/dev/null; then
  echo "magi-entrypoint: closed the web port(s) $WEB_PORTS to the Magi on IPv4 only ($web_block_err); on IPv6 the login and the /mcp token stay the boundary (D-08)" >&2
fi

# The server reads the keys from MAGI_KEYS_DIR and builds its database URL from MAGI_DATABASE_PASSWORD_FILE (both set by compose).
export MAGI_DATA_DIR=${MAGI_DATA_DIR:-/data}
export HOME=/home/magi USER=magi LOGNAME=magi

cd /opt/magi/server
# Nothing MAGI makes is open to users outside its group (ruling 3 m3): a Magus reaches a path only where runtime/owner.ts opened it.
umask 007
[ $# -gt 0 ] || set -- node /opt/magi/server/dist/main.js
exec setpriv --reuid=magi --regid=magi --init-groups -- "$@"
