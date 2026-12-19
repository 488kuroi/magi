-- The agent's cumulative cost survives a session resume: MAGI keeps the session total, so the first turn after a restart is charged only what it cost.
alter table native_sessions add column cost_total numeric not null default 0;
