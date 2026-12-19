# Hosting the knowledge base on Supabase

The skill keeps its shared memory behind a small HTTP API (`CONTEXT_API_URL`, Bearer
`CONTEXT_API_TOKEN`) with PostgreSQL underneath. If you have no server of your own, a Supabase
project hosts both: the API runs as the Edge Function `context`, and its tables live in the
project's Postgres. The free plan is enough for one person or a small team.

Every agent on every machine that points at the same URL shares one memory. The CLI and the
hooks do not change: they only see a URL and a token.

## Set up (about 10 minutes)

1. **Create a project** at <https://supabase.com/dashboard>. Pick the region closest to you;
   the notes your agents write will live there. Write down the **project ref**: the 20 letters
   and digits in `https://<ref>.supabase.co` (Project Settings > General).
2. **Log the Supabase CLI in once** on this machine (it opens the browser):
   ```bash
   npx supabase login
   ```
   In Windows PowerShell with script execution disabled, type `npx.cmd` instead of `npx`.
3. **Run the setup script** from the skill folder:
   ```bash
   node scripts/setup-supabase.mjs --project-ref <ref>
   ```
   It:
   - creates a random `CONTEXT_API_TOKEN` and stores it as the function's secret, through a
     temporary file and never on screen;
   - deploys the function `context` (`supabase/functions/context`) with Supabase JWT checks
     off, because the function checks its own token;
   - writes `CONTEXT_API_URL` and `CONTEXT_API_TOKEN` into the `env` block of
     `<root>/.claude/settings.local.json`, or `~/.claude/settings.json` when the skill is not
     under a `<root>/.agents/skills/` folder (`--settings <file>` picks another file);
   - calls `GET /health` and an authorized `GET /modules`.

   A settings file that already points at another API is left alone unless you pass `--force`.
   Recent Supabase CLIs refuse to change a hosted project when an agent runs them ("Confirmation
   required"): an agent adds `--yes`, which the script passes on, only after the person agreed.
   `--dry-run` shows the steps without running them. Running the script again keeps the token
   when the settings already point at the same project.
4. **Other machines**: copy the two variables into their settings. Do not run the script
   there, because it would set a new token and lock out the first machine.

The first request creates the tables (`system_knowledge`, `agent_tasks`, `git_commits`,
`knowledge_edges`) and their search indexes. Later requests only check that they exist.

## Security

- **No Supabase key leaves Supabase.** Machines hold only `CONTEXT_API_TOKEN`. The function
  reaches the database through `SUPABASE_DB_URL`, which Supabase gives every function.
- **The REST API sees nothing.** The tables sit in the `public` schema, which Supabase also
  serves to anyone with the project's public key. The function turns row level security on
  with no policy, so that key reads and writes nothing; the function owns the tables and is
  not affected. Checked: a role with `SELECT` on the tables sees 0 rows; the owner sees them all.
- **The token is the only lock.** Treat it like a password. To rotate it, delete the
  variables from the settings and run the script again, then copy the new pair to the other
  machines.
- **The notes are your data on a third-party cloud.** Keep secrets out of them (the skill's
  rules already forbid it) and think twice before writing personal data. The table editor and
  the SQL editor in the Supabase dashboard let you read, fix or delete any note.

## What differs from a self-hosted server

| Feature | Supabase Edge Function | Long-lived Node server |
|---|---|---|
| Keyword search (Portuguese + English stems), drafts, tasks, digest, file links | yes | yes |
| Graph walks (`neighbours`, `impact`) | recursive SQL query | Apache AGE when installed, else the same SQL |
| Meaning-based search (multilingual-e5 model) | off (the 120 MB model does not fit the 256 MB function) | on when `@huggingface/transformers` is installed |
| Limits | 2 s of CPU and 150 s per request (free plan) | none |

The **free plan pauses a project after 7 days without requests.** An agent session calls the
API at every start, so a machine in daily use keeps it awake. After a pause, the CLI reads its
local copy (`.agents/context.db`, refreshed by `context-cli pull`) and refuses to write until
you restore the project in the dashboard.

## Self-hosting instead

The same server file runs under Node:
`node supabase/functions/_shared/server.mjs`, with `pg` installed and `DATABASE_URL` (or
`PGHOST`/`PGUSER`/`PGPASSWORD`/`PGDATABASE`) and `CONTEXT_API_TOKEN` set. It listens on `PORT`
(8080) under `BASE_PATH` (`/v1/context`), so `CONTEXT_API_URL` is
`http(s)://<host>:8080/v1/context`. Put it behind TLS.

## Interacting with the data

Supabase's dashboard is the quickest way to look at the base: the Table Editor lists the notes
and the SQL Editor answers questions such as "how many debts are open per project". For an
agent, the official Supabase MCP server can do the same. Run it read-only and scoped to this
project (`--read-only --project-ref=<ref>`), so an agent can query the notes but never change
the schema or write around the API.
