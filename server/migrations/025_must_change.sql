-- Spec 2026-12-19-initial-password: the password came from MAGI_INITIAL_PASSWORD (docker/.env), so it must be changed at the first
-- sign-in. While true, the API answers 403 to everything but the change, the sign-out and the session read. Cleared by the change.
alter table login add column must_change boolean not null default false;
