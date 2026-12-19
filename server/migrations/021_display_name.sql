-- Spec 2026-12-18-profile-and-info: the user's display name (Profile, sidebar). Not used to sign in. Empty: none set.
alter table login add column display_name text not null default '';
