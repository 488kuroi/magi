-- Spec 2026-12-09-synthesizer-any-agent: Settings > Magi > SYNTHESIZER, the agent and model the Synthesizer runs on. No row = Melchior's
-- agent and model (store/magiConfig.ts synthOf). Removing an agent deletes the row that names it, in the same transaction
-- (store/agents.ts remove), so the Synthesizer falls back to Melchior's agent.
create table magi_synth_config (
  user_id text primary key,
  agent text not null,
  model text not null
);
