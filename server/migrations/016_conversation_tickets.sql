-- Ticket → Conversation (spec 2026-12-08-ticket-to-conversation, ticket 16): a Conversation has at most one tracker Ticket, linked by the
-- user, with the requirements snapshot saved at the link (WORK-01): title, description Markdown and attachments (name and link), no
-- comments. The snapshot never changes; there is no unlink. It never holds a secret: the tracker's own text and links only.
create table conversation_tickets (
  conversation_id text primary key references conversations on delete cascade,
  source text not null check (source in ('jira', 'linear')),
  key text not null,
  title text not null,
  url text not null,
  snapshot jsonb not null,
  linked_at timestamptz not null default now()
);
create index conversation_tickets_ticket on conversation_tickets (source, key);
