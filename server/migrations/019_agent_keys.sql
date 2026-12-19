-- Spec 2026-12-09-agent-keys-in-page: an agent's API key set from Settings > Agents, one per agent id, sealed with the master key like a
-- Connector secret (store/agentKeys.ts). No foreign key to agents: a MAGI entry may get its key before it is installed.
create table agent_keys (
  user_id text not null,
  agent_id text not null,
  secret bytea not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, agent_id)
);
