-- The API login (spec 2026-12-02 §5): one password, set at first start; sessions by cookie.
-- login: one row per user (MAGI has one, 'magi'); the primary key makes a second setup fail, also when two run at once.
-- hash and salt are hex: Node crypto.scrypt over the password with a random salt.
create table login (user_id text primary key, hash text not null, salt text not null);
-- login_sessions.id is the SHA-256 (hex) of the cookie's random value, never the value itself.
create table login_sessions (id text primary key, user_id text not null, created_at timestamptz not null default now(), expires_at timestamptz not null);
