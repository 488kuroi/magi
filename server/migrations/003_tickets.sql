-- MAGI slice 3: the user's own tracker operations are logged too (actor 'user', no Magus, no Conversation),
-- and the Tickets page's filters are saved on the server, one row per user.
alter table connector_calls add column actor text;
update connector_calls set actor = magus;
alter table connector_calls
  alter column actor set not null,
  alter column magus drop not null,
  alter column conversation_id drop not null;

create table ticket_filters (
  user_id text primary key,
  filter jsonb not null,
  updated_at timestamptz not null default now()
);
