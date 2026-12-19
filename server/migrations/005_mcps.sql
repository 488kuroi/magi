-- External MCP servers: the name in the clear, everything else (connection, rules, per-Magus switches and rules) sealed with the master key.
create table mcps (
  id text primary key,
  user_id text not null,
  name text not null,
  secret bytea not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, name)
);
