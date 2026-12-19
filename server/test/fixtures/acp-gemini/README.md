Gemini CLI 0.70.0 ACP lines (JSON-RPC 2.0, one per line) for server/test/gemini.test.ts.

- From the probe's raw lines (research/2026-11-19-gemini-adapter-probe.md, sections 1-3 and 6): `handshake.jsonl` (initialize and session/new responses), `turn-say.jsonl` (usage_update, shell tool_call/tool_call_update, agent_message_chunk, session/prompt response), `approval-mcp.jsonl` (the live MCP permission request and its failed update). Where the probe trimmed a line ("...", ids, mode names, auth method names) the missing parts were filled in by hand; the shell cwd text was changed to the test worktree `/w/casper`.
- Hand-written from the ACP schema and Gemini's source (`toPermissionOptions`, `runTool` in bundle/gemini-AYDYW6NZ.js), not captured live: `approval-exec.jsonl` (shell permission request), `approval-edit.jsonl` (replace / write_file diff requests), `cancelled.jsonl` (session/prompt answered `cancelled`, no usage, as in the source), `failed.jsonl` (JSON-RPC error on session/prompt, message from the probe's run #1).

Task 14 records real lines and re-checks them.
