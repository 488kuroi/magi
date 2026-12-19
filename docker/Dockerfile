# MAGI image: the server (with the web build) plus the Magus users. Build context: the MAGI folder (see compose.yaml).
# No agent is preinstalled: agents are installed from the Install button, into /data/agents.

FROM node:22-bookworm-slim AS build
WORKDIR /opt/magi/server
COPY server/package.json server/package-lock.json ./
RUN npm ci
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build && npm prune --omit=dev
# Gemini's system settings text (server/src/agents/files.ts): the entrypoint installs it per Magus, root's (Gemini skips any other).
RUN node --input-type=module -e "import { geminiSystemSettingsText } from '/opt/magi/server/dist/agents/files.js'; process.stdout.write(geminiSystemSettingsText())" >/opt/magi/gemini-system-settings.json \
 && node -e "JSON.parse(require('fs').readFileSync('/opt/magi/gemini-system-settings.json', 'utf8'))"
WORKDIR /opt/magi/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:22-bookworm-slim
# The magi user's ids: on a Linux host set them to the host user's, so files MAGI writes in the share belong to that user.
ARG MAGI_UID=1000
ARG MAGI_GID=1000
# MAGI never runs as root (final review I3): 0 would make magi a second root and void every boundary below.
RUN [ "$MAGI_UID" != 0 ] && [ "$MAGI_GID" != 0 ] \
 || { echo "MAGI_UID and MAGI_GID must not be 0 (root): set them to the ids of the user who owns the share, never root's (docker/README.md)" >&2; exit 1; }
# Every other id is pinned (rulings D9, D10): adding a user must never shift the ids the data volume keeps, and the pinned ids sit in a
# high range so that magi can take the host user's ids (1000, 1001…) on any host. magi takes MAGI_UID/MAGI_GID even where a system id
# of the base image has it (-o), but never a pinned one: magi would then be that Magus, or share its group.
# Pinned: users (and their own groups) melchior 60001, balthasar 60002, casper 60003, installer 60004, runner 60005, synth 60011; groups
# g-magi-all 60006, g-melchior 60007, g-balthasar 60008, g-casper 60009, g-stage 60010, g-synth 60012, g-agents 60013. The entrypoint
# records them in /data/.magi-ids.
RUN for id in "$MAGI_UID" "$MAGI_GID"; do case "$id" in 6000[1-9]|6001[0-3]) \
      echo "MAGI_UID and MAGI_GID must not be in 60001-60013 (the image's pinned users and groups), got $id (docker/README.md)" >&2; exit 1 ;; esac; done
# iptables: the entrypoint closes MAGI's web port to the Magi with owner rules (D-08; compose gives the container NET_ADMIN).
RUN apt-get update \
 && apt-get install -y --no-install-recommends sudo procps git ca-certificates unzip iptables \
 && rm -rf /var/lib/apt/lists/*
# magi is MAGI; melchior, balthasar, casper are the Magi; installer runs install scripts. Each has its own group, and no Magus nor
# installer is in magi's. The node image's user (uid 1000) goes first so magi can take any id. Every other id is pinned (above).
# MAGI reaches the Magi's folders through one group per Magus, g-<magus> = magi + that Magus, and shares read-only files through
# g-magi-all = magi + the three Magi (server/src/runtime/owner.ts). installer is in none of them; it shares only g-stage with magi
# (the staging folder of installs, docker/magi-install). Every home is its user's own (700): no Magus, nor installer, can read magi's
# or another's (docker/magi-launch gives each Magus its own HOME).
# runner runs the merged services (docker/magi-serve): its own group only, no key, no Magus group, no MAGI data; it writes only
# /data/services (spec 2026-12-04-reachable-services §5).
# synth runs the Synthesizer's agent (spec 2026-12-09-synthesizer-any-agent) through magi-launch, with only that agent's key in its
# environment. It is in no Magus group and not in g-magi-all (the shared uploads): only in g-agents (magi, the three Magi and synth: the
# installed agents, read and run) and g-synth (magi + synth: its run folders under /data/synth). It reads no key file, no MAGI data and
# no Magus copy.
RUN userdel -r node \
 && groupadd -o -g "$MAGI_GID" magi \
 && useradd -m -o -u "$MAGI_UID" -g magi -s /bin/bash magi \
 && for e in melchior:60001 balthasar:60002 casper:60003 installer:60004 runner:60005 synth:60011; do \
      u=${e%%:*} i=${e##*:}; groupadd -g "$i" "$u" && useradd -m -u "$i" -g "$u" -s /bin/bash "$u" || exit 1; done \
 && groupadd -g 60006 g-magi-all \
 && for e in melchior:60007 balthasar:60008 casper:60009; do \
      u=${e%%:*}; groupadd -g "${e##*:}" "g-$u" && usermod -aG "g-$u,g-magi-all" "$u" && usermod -aG "g-$u" magi || exit 1; done \
 && usermod -aG g-magi-all magi \
 && groupadd -g 60010 g-stage && usermod -aG g-stage magi && usermod -aG g-stage installer \
 && groupadd -g 60012 g-synth && usermod -aG g-synth magi && usermod -aG g-synth synth \
 && groupadd -g 60013 g-agents && for u in magi melchior balthasar casper synth; do usermod -aG g-agents "$u" || exit 1; done \
 && chmod 700 /home/magi /home/melchior /home/balthasar /home/casper /home/installer /home/runner /home/synth \
 && mkdir -p /data/agents /data/work /data/uploads /data/staging /data/services /data/synth /srv/magi-host /run/magi-secrets \
 && chown magi:magi /data /data/agents /data/work /data/uploads /srv/magi-host /run/magi-secrets \
 && chown magi:g-stage /data/staging \
 && chown runner:runner /data/services \
 && chown magi:g-synth /data/synth \
 && chmod 3770 /data/synth \
 && chmod 700 /srv/magi-host /run/magi-secrets \
 && chmod 2750 /data/staging \
 && chmod 711 /data/services
COPY docker/entrypoint.sh /usr/local/bin/magi-entrypoint
COPY docker/magi-launch /usr/local/bin/magi-launch
COPY docker/magi-reap /usr/local/bin/magi-reap
COPY docker/magi-install /usr/local/bin/magi-install
COPY docker/magi-serve /usr/local/bin/magi-serve
# uv, for registry agents distributed with uvx (docker/magi-install runs it as installer).
COPY --from=ghcr.io/astral-sh/uv:0.8.0 /uv /usr/local/bin/uv
COPY docker/check.sh /usr/local/lib/magi/check.sh
COPY docker/sudoers-magi /etc/sudoers.d/magi
# A checkout with CRLF line endings (Windows) must not break the scripts or the sudoers rule.
RUN sed -i 's/\r$//' /usr/local/bin/magi-entrypoint /usr/local/bin/magi-launch /usr/local/bin/magi-reap /usr/local/bin/magi-install /usr/local/bin/magi-serve /usr/local/lib/magi/check.sh /etc/sudoers.d/magi \
 && chown root:root /usr/local/bin/magi-entrypoint /usr/local/bin/magi-launch /usr/local/bin/magi-reap /usr/local/bin/magi-install /usr/local/bin/magi-serve /usr/local/bin/uv /usr/local/lib/magi/check.sh /etc/sudoers.d/magi \
 && chmod 755 /usr/local/bin/magi-entrypoint /usr/local/bin/magi-launch /usr/local/bin/magi-reap /usr/local/bin/magi-install /usr/local/bin/magi-serve /usr/local/bin/uv /usr/local/lib/magi/check.sh \
 && chmod 440 /etc/sudoers.d/magi \
 && visudo -cf /etc/sudoers.d/magi
COPY --from=build /opt/magi/server/package.json /opt/magi/server/package.json
COPY --from=build /opt/magi/server/node_modules /opt/magi/server/node_modules
COPY --from=build /opt/magi/server/dist /opt/magi/server/dist
COPY server/migrations /opt/magi/server/migrations
COPY --from=build /opt/magi/gemini-system-settings.json /usr/local/lib/magi/gemini-system-settings.json
RUN chown root:root /usr/local/lib/magi/gemini-system-settings.json && chmod 644 /usr/local/lib/magi/gemini-system-settings.json
COPY --from=build /opt/magi/web/dist /opt/magi/web/dist
# The image's version: a hash of the server, the web page and the entrypoint. The entrypoint's sweep of /data's modes runs once per
# version (docker/entrypoint.sh), not at every start.
RUN find /opt/magi/server/dist /opt/magi/web/dist /usr/local/bin/magi-entrypoint -type f -exec sha256sum {} + | sort | sha256sum | cut -d' ' -f1 \
    >/usr/local/lib/magi/image-version \
 && chown root:root /usr/local/lib/magi/image-version && chmod 644 /usr/local/lib/magi/image-version
ENV MAGI_DATA_DIR=/data
EXPOSE 5175
# Starts as root for the set-up only; the server runs as magi (entrypoint.sh).
ENTRYPOINT ["/usr/local/bin/magi-entrypoint"]
