-- The operations history (ticket 18, Settings > Operations): what MAGI did and who started it, kept with no expiry.
-- Append-only: a row is never changed or deleted (the trigger refuses both). It never holds a secret: no password, token, key,
-- cookie value or setup token (store/operations.ts cleans every row before it is written).
-- by: 'user', 'system', a Magus name, or the address of a failed login. details: an ordered list of [label, value] pairs.
create table operations (
  id bigserial primary key,
  at timestamptz not null default now(),
  kind text not null check (kind in ('login', 'conversation', 'apply', 'service', 'agent', 'credential')),
  outcome text not null check (outcome in ('ok', 'warn', 'failed')),
  title text not null,
  by text not null,
  details jsonb not null default '[]'::jsonb
);
create index operations_kind_id on operations (kind, id desc);
create index operations_problems_id on operations (id desc) where outcome <> 'ok';

create function operations_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'the operations log is append-only';
end;
$$;
create trigger operations_append_only before update or delete on operations for each row execute function operations_append_only();
