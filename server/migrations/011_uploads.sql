-- Uploaded files (spec 2026-12-02-docker-runtime §8): saved once on disk under <dataDir>/uploads/<conv>/<scope>/<stored>, referenced
-- by path in the message. `name` is the original name the user gave (shown to the Magi); `stored` the generated, safe file name.
create table uploads (
  id text primary key,
  conversation_id text not null references conversations on delete cascade,
  scope text not null check (scope in ('shared', 'melchior', 'balthasar', 'casper')),
  name text not null,
  stored text not null,
  size bigint not null,
  created_at timestamptz not null default now()
);
create index uploads_conversation on uploads (conversation_id, created_at);

-- Deleting a Magus's private exchange (spec decision 12) removes events: the next event must still get a number above every one an
-- open stream has already seen, so the highest number ever given is kept here.
alter table conversations add column events_seq int not null default 0;
