# MAGI server

TypeScript on Node. It runs the three Magi (Claude Code, stream-json), the Synthesizer and the vote, and stores every Conversation in Postgres.

## Postgres (once)

```sh
docker run -d --name magi-pg -e POSTGRES_USER=magi -e POSTGRES_PASSWORD=magi -e POSTGRES_DB=magi \
  -p 127.0.0.1:5433:5432 -v magi-pgdata:/var/lib/postgresql/data pgvector/pgvector:pg17
docker exec magi-pg psql -U magi -c 'create database magi_test'   # for the tests
```

Later: `docker start magi-pg`.

## Run

```sh
npm install
npm test            # needs magi-pg (uses the magi_test database)
npm run build && npm start   # http://127.0.0.1:5175, the web dev server proxies /api here
```

The Anthropic key is read from `~/.magi/anthropic.key`. Env overrides: `MAGI_PORT`, `MAGI_DATABASE_URL`, `MAGI_DATA_DIR`, `MAGI_PROJECT_DIR`, `MAGI_SYNTH_MODEL` (default `claude-haiku-5-5`), `MAGI_BUDGET_USD` (default `0.30` per Magus process).
