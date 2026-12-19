-- The operations history gets the kind `ticket` (spec 2026-12-07 §1): a write or delete on a tracker Ticket (Linear, Jira, Notion), made
-- by the user from the Tickets page or by a Magus through its Connector tools. Reads are never logged. 014 is left as it was.
alter table operations drop constraint operations_kind_check;
alter table operations add constraint operations_kind_check check (kind in ('login', 'conversation', 'apply', 'service', 'agent', 'credential', 'ticket'));
