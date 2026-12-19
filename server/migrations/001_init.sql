-- MAGI slice 1: Projects, Conversations, their append-only event log, and the last native session per Magus.
-- Every row carries user_id (directly or through its project) so Project isolation stays testable (Q-05, NFR-03).
create table projects (
  id text primary key,
  user_id text not null,
  folder text not null unique,
  name text not null,
  created_at timestamptz not null default now()
);

create table conversations (
  id text primary key,
  user_id text not null,
  project_id text not null references projects on delete cascade,
  title text not null default '',
  status text not null default 'active' check (status in ('active', 'archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index conversations_project_updated on conversations (project_id, updated_at desc);

create table events (
  conversation_id text not null references conversations on delete cascade,
  seq int not null,
  at timestamptz not null default now(),
  type text not null,
  magus text,
  data jsonb not null,
  primary key (conversation_id, seq)
);

create table native_sessions (
  conversation_id text not null references conversations on delete cascade,
  magus text not null,
  session_id text not null,
  created_at timestamptz not null default now(),
  primary key (conversation_id, magus)
);
