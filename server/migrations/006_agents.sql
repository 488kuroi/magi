-- Agents the user installed (registry or custom). Nothing is inserted: existing Claude and Codex Magi show "adapter not installed" until Install is pressed.
alter table magi_magus_config drop constraint if exists magi_magus_config_agent_check;

create table agents (
  user_id text not null,
  id text not null,
  version text not null,
  source text not null check (source in ('registry', 'custom')),
  status text not null check (status in ('installed', 'to install in Docker')),
  command text not null,
  args jsonb not null default '[]',
  key_file text not null,
  key_env text not null,
  models jsonb,
  primary key (user_id, id)
);
