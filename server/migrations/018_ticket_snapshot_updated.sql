-- Requirements watcher (spec 2026-12-08-requirements-watcher): when the user's Confirm update last replaced the snapshot (null: the
-- snapshot is still the one saved at the link). The Magi's Ticket text says which.
alter table conversation_tickets add column snapshot_updated_at timestamptz;
