# Changelog

All notable changes to MAGI are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## 0.1.0-beta — 2026-12-19

The first public beta.

### What MAGI does

- **Three Magi, one answer.** MELCHIOR, BALTHASAR and CASPER are three AI coding agents (Claude Code, Codex or any other supported
  agent, each with its own model) that work on the same request in parallel, each in its own copy of the Project.
- **Deliberation.** The Magi read and score each other's work; the best parts are merged into one version, checked by the others,
  and published. A Synthesizer writes one reply for the user.
- **Real boundaries.** Each Magus runs as its own Linux user in the container: it cannot read MAGI's key files or the other Magi's
  copies. Tracker writes and risky commands wait for the user's approval unless AUTO is on.
- **Projects.** Git repositories (the result lands on a branch `magi/<conversation>`) and plain folders (the result is written only
  when the user presses Apply). Several Projects, switched without a restart.
- **Tickets.** Linear and Jira: read, write, comment and attach from the Tickets page; start a Conversation from a Ticket; a notice
  when its requirements change; a "ready for review" suggestion with a one-click status move after a publish (never automatic).
- **Services.** Apps the Magi build are run by MAGI on a port of its own and reachable from the browser; they restart with MAGI and
  keep their log.
- **Operations.** One history of sign-ins, Conversations, Apply, services, agents, credentials and tracker writes.
- **Settings.** Agents and their API keys, models per Magus and for the Synthesizer, Connectors, MCP servers, a Profile with a display
  name and a password change.
- **Install.** One Docker Compose file, with setup notes for macOS, Linux and Windows hosts.

### Known limits

- One user per installation, sign-in with a password only.
- One Conversation runs at a time.
- The page is reachable only from the computer MAGI runs on (127.0.0.1).
- Tested end to end on macOS only; Linux and Windows hosts are not yet tested.
