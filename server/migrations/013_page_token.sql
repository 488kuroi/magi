-- The session is bound to MAGI's own origin (spec 2026-12-04 §6b, ruling S9): login also hands the page a second secret, the page
-- token, which it keeps in localStorage (separate per origin, port included) and sends as X-Magi-Session on every /api call.
-- login_sessions.page_token is the SHA-256 (hex) of that token, never the token itself; it ends with its row (logout, expiry).
-- Nullable: a session opened before this migration has no token and is refused, so its browser logs in again.
alter table login_sessions add column page_token text;
