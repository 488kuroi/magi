-- Ticket review suggestion (spec 2026-12-18-ticket-review-suggestion): after a merged version is published in a Conversation linked to
-- a Ticket, the notice "ready for review" waits here until the user presses Move or Dismiss. { folder: boolean, branch: text, at: text }.
alter table conversation_tickets add column review jsonb;
