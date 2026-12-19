-- Reachable services (spec 2026-12-04 §2): a port leased from the pool to a service a Magus (or the merged result) runs for a
-- Conversation. One port per row, one row per (Conversation, owner, name); deleting the Conversation frees its ports.
create table services (
  id text primary key,
  conversation_id text not null references conversations on delete cascade,
  owner text not null check (owner in ('merged', 'melchior', 'balthasar', 'casper')),
  name text not null,
  kind text not null check (kind in ('http', 'tcp')),
  path text not null default '',
  port int not null,
  cwd text,
  command text,
  created_at timestamptz not null default now(),
  unique (port),
  unique (conversation_id, owner, name)
);
