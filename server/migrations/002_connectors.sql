-- MAGI slice 2: Connectors (one per service per user), each Magus's Grant on it, and the log of every connector call.
-- The secret is sealed with the master key (ticket 07); no row in grants means the Grant is off.
create table connectors (
  id text primary key,
  user_id text not null,
  kind text not null check (kind in ('linear', 'jira', 'notion')),
  account jsonb not null default '{}',
  secret bytea not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, kind)
);

create table grants (
  connector_id text not null references connectors on delete cascade,
  magus text not null,
  level text not null check (level in ('read', 'write')),
  primary key (connector_id, magus)
);

create table connector_calls (
  id bigserial primary key,
  at timestamptz not null default now(),
  conversation_id text not null,
  magus text not null,
  tool text not null,
  input jsonb not null,
  ok boolean not null,
  error text
);
