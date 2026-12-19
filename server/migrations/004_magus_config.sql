-- MAGI Magus configuration: the general rules text, and one row per Magus (agent, model, role, advanced settings per agent).
create table magi_general (
  user_id text primary key,
  text text not null
);

create table magi_magus_config (
  user_id text not null,
  magus text not null check (magus in ('melchior', 'balthasar', 'casper')),
  agent text not null check (agent in ('claude', 'codex', 'gemini')),
  model text not null,
  role text not null,
  advanced jsonb not null default '{}',
  primary key (user_id, magus)
);
