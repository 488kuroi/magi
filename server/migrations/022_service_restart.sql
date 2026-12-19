-- Update 2026-12-18 (spec 2026-12-04-reachable-services): merged services restart with MAGI and their log is kept.
-- wanted: MAGI was running this merged service and the user did not stop it (set true at a start, false at Stop, Remove or a failure).
-- log: the last output lines (at most 200) of the service, as the card's Log shows them.
alter table services
  add column wanted boolean not null default false,
  add column log jsonb not null default '[]';
