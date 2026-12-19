-- Requirements watcher (spec 2026-12-08-requirements-watcher): the snapshot of 016 now changes, but only when the user confirms the
-- update after the Magi's review. The notice of a changed Ticket lives on the link row (at most one per Conversation, kept across a
-- restart): the Ticket's new version (link + snapshot) and its state, `pending` until the user answers, `review` after "Notify the Magi"
-- until "Confirm update". `ignored`: the version the user chose to ignore, so the same difference is not raised again. Never a secret.
alter table conversation_tickets
  add column notice jsonb,
  add column notice_state text check (notice_state in ('pending', 'review')),
  add column notice_at timestamptz,
  add column ignored jsonb,
  add constraint conversation_tickets_notice check ((notice is null) = (notice_state is null));
