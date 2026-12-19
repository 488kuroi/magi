-- Spec 2026-12-19-languages: the UI language the user picked on Profile. en is the default.
alter table login add column language text not null default 'en' check (language in ('en', 'it', 'fr', 'de', 'es'));
