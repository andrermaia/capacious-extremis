// Context API — shared knowledge base for the managing-system-context agents.
// Zero framework: node:http + pg. Mirrors the JSON shapes of the CLI's local
// SQLite adapter so `context-cli.mjs --api-url` behaves identically.
// The same file runs as a long-lived Node server (Docker, `node server.mjs`) and inside a
// Supabase Edge Function (Deno), which imports handle() and prepare() instead.
import http from 'node:http';
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { startSemantic, semanticHits, semanticStatus, similarities, commitSimilarities } from './semantic.mjs';

const PORT = Number(process.env.PORT || 8080);
const BASE_PATH = process.env.BASE_PATH || '/v1/context';
const TOKEN = process.env.CONTEXT_API_TOKEN || '';

if (!TOKEN) {
  console.error('[boot] CONTEXT_API_TOKEN is required');
  process.exit(1);
}

// A connection URL wins (DATABASE_URL, or SUPABASE_DB_URL inside a Supabase Edge Function);
// otherwise the PG* variables. SSL follows PGSSLMODE / the URL's sslmode, as in libpq.
const DB_URL = process.env.DATABASE_URL || process.env.SUPABASE_DB_URL || '';
const pool = new pg.Pool(DB_URL
  ? { connectionString: DB_URL, max: Number(process.env.PGPOOL_MAX || 3), idleTimeoutMillis: 30000 }
  : {
    host: process.env.PGHOST || 'db',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER,
    password: process.env.PGPASSWORD,
    database: process.env.PGDATABASE,
    max: Number(process.env.PGPOOL_MAX || 8),
    idleTimeoutMillis: 30000,
  });

// On Supabase the public schema is also served by its REST API to anyone holding the
// project's public key: row level security with no policy closes that door, and this
// server (the table owner) is unaffected. CONTEXT_ENABLE_RLS=1 does the same elsewhere.
const ENABLE_RLS = Boolean(process.env.SUPABASE_URL) || process.env.CONTEXT_ENABLE_RLS === '1';
const RLS_TABLES = ['system_knowledge', 'agent_tasks', 'git_commits', 'knowledge_edges'];

const KNOWLEDGE_TYPES = ['architecture_decision', 'system_model', 'current_behavior', 'future_revision', 'technical_debt'];
const PHASES = ['implemented', 'in_progress', 'queued', 'deprioritized'];
const TASK_STATUS = ['PLANNED', 'IN_PROGRESS', 'DONE', 'BLOCKED'];

const DDL = `
CREATE TABLE IF NOT EXISTS system_knowledge (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    module TEXT NOT NULL,
    feature TEXT NOT NULL,
    knowledge_type TEXT NOT NULL CHECK (knowledge_type IN ('architecture_decision','system_model','current_behavior','future_revision','technical_debt')),
    phase TEXT NOT NULL CHECK (phase IN ('implemented','in_progress','queued','deprioritized')),
    tasks_progress TEXT DEFAULT NULL,
    summary TEXT NOT NULL CHECK (char_length(summary) <= 250),
    details TEXT DEFAULT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_knowledge_project_module ON system_knowledge(project_id, module);
CREATE INDEX IF NOT EXISTS idx_knowledge_project_phase ON system_knowledge(project_id, phase);

CREATE TABLE IF NOT EXISTS agent_tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    module TEXT NOT NULL,
    task_description TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('PLANNED','IN_PROGRESS','DONE','BLOCKED')),
    current_step TEXT DEFAULT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON agent_tasks(project_id, status);
-- Portuguese keywords next to the English summary, so a request in Portuguese finds it.
ALTER TABLE system_knowledge ADD COLUMN IF NOT EXISTS keywords TEXT DEFAULT NULL;
-- Files a row is about (lower case, forward slashes, as mentioned or edited): the edit hook warns
-- about the row when an agent edits a matching file.
ALTER TABLE system_knowledge ADD COLUMN IF NOT EXISTS paths TEXT[] DEFAULT NULL;
-- How often agents opened the note (GET /knowledge/:id): a light tiebreaker in /search.
ALTER TABLE system_knowledge ADD COLUMN IF NOT EXISTS uses INTEGER NOT NULL DEFAULT 0;
ALTER TABLE system_knowledge ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ DEFAULT NULL;

-- Commits of the repositories under the projects root (ingested by the skill's
-- ingest-commits.mjs), so a search finds what changed, when and in which files.
CREATE TABLE IF NOT EXISTS git_commits (
    repo TEXT NOT NULL,
    sha TEXT NOT NULL,
    project_id TEXT NOT NULL,
    committed_at TIMESTAMPTZ NOT NULL,
    author TEXT DEFAULT NULL,
    subject TEXT NOT NULL,
    body TEXT DEFAULT NULL,
    files TEXT DEFAULT NULL,
    PRIMARY KEY (repo, sha)
);
CREATE INDEX IF NOT EXISTS idx_commits_repo_date ON git_commits(repo, committed_at DESC);

-- Typed relations between rows (the graph of the base, kept relational): supersedes,
-- depends_on, contradicts, refers_to. Files stay in system_knowledge.paths; commits reach
-- rows through those files.
CREATE TABLE IF NOT EXISTS knowledge_edges (
    from_project TEXT NOT NULL,
    from_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('supersedes','depends_on','contradicts','refers_to')),
    to_project TEXT NOT NULL,
    to_id TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (from_project, from_id, kind, to_project, to_id)
);
CREATE INDEX IF NOT EXISTS idx_edges_to ON knowledge_edges(to_project, to_id);
-- The map of entities (17/10/2026) adds dependency kinds and what each edge is about.
ALTER TABLE knowledge_edges ADD COLUMN IF NOT EXISTS detail TEXT DEFAULT NULL;
ALTER TABLE knowledge_edges DROP CONSTRAINT IF EXISTS knowledge_edges_kind_check;
ALTER TABLE knowledge_edges ADD CONSTRAINT knowledge_edges_kind_check CHECK (kind IN ('supersedes','depends_on','contradicts','refers_to','calls','notifies','auth_via','stores_in','runs_on','deploys_via'));
`;

// Search columns: lower case, no accents, computed once when a row is written (a stored
// generated column), so a search never normalises 700 kB of details per word (2.4 s -> 56 ms).
// Applied after the main DDL and never fatal: without them the search falls back to inline
// normalisation, slower but correct.
const N = (expr) => `translate(lower(${expr}), '${'áàâãäåéèêëíìîïóòôõöúùûüçñ'}', '${'aaaaaaeeeeiiiiooooouuuucn'}')`;
const SEARCH_DDL = [
  `ALTER TABLE system_knowledge ADD COLUMN IF NOT EXISTS n_top text GENERATED ALWAYS AS (${N("coalesce(summary, '') || ' ' || id || ' ' || coalesce(keywords, '')")}) STORED`,
  `ALTER TABLE system_knowledge ADD COLUMN IF NOT EXISTS n_mid text GENERATED ALWAYS AS (${N("coalesce(module, '') || ' ' || coalesce(feature, '')")}) STORED`,
  `ALTER TABLE system_knowledge ADD COLUMN IF NOT EXISTS n_low text GENERATED ALWAYS AS (${N("coalesce(details, '')")}) STORED`,
  `ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS n_text text GENERATED ALWAYS AS (${N("coalesce(task_description, '') || ' ' || coalesce(current_step, '')")}) STORED`,
  `ALTER TABLE git_commits ADD COLUMN IF NOT EXISTS n_subject text GENERATED ALWAYS AS (${N('subject')}) STORED`,
  `ALTER TABLE git_commits ADD COLUMN IF NOT EXISTS n_files text GENERATED ALWAYS AS (${N("coalesce(files, '')")}) STORED`,
  `ALTER TABLE git_commits ADD COLUMN IF NOT EXISTS n_body text GENERATED ALWAYS AS (${N("coalesce(body, '')")}) STORED`,
];
let storedSearchColumns = false;

// Full-text columns (tested 17/10/2026): the Portuguese stemmer gets "renovação" and "renova"
// to the same stem only WITH accents ("renovacao" -> "renovaca"), and requests come with or
// without them, so each column holds the stems of the text as written AND without accents, in
// Portuguese and in English (summaries are English). No unaccent extension needed: the same
// translate() as the n_* columns. Never fatal: without them the search uses the n_* columns.
const BOTH = (expr) => `to_tsvector('portuguese', ${expr}) || to_tsvector('portuguese', ${N(expr)}) || `
  + `to_tsvector('english', ${expr}) || to_tsvector('english', ${N(expr)})`;
const FTS_DDL = [
  `ALTER TABLE system_knowledge ADD COLUMN IF NOT EXISTS f_top tsvector GENERATED ALWAYS AS (${BOTH("coalesce(summary, '') || ' ' || replace(id, '-', ' ') || ' ' || coalesce(keywords, '')")}) STORED`,
  `ALTER TABLE system_knowledge ADD COLUMN IF NOT EXISTS f_mid tsvector GENERATED ALWAYS AS (${BOTH("coalesce(module, '') || ' ' || coalesce(feature, '')")}) STORED`,
  `ALTER TABLE system_knowledge ADD COLUMN IF NOT EXISTS f_low tsvector GENERATED ALWAYS AS (${BOTH("coalesce(details, '')")}) STORED`,
  `ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS f_text tsvector GENERATED ALWAYS AS (${BOTH("coalesce(task_description, '') || ' ' || coalesce(current_step, '')")}) STORED`,
  `ALTER TABLE git_commits ADD COLUMN IF NOT EXISTS f_subject tsvector GENERATED ALWAYS AS (${BOTH('subject')}) STORED`,
  `ALTER TABLE git_commits ADD COLUMN IF NOT EXISTS f_body tsvector GENERATED ALWAYS AS (${BOTH("coalesce(body, '')")}) STORED`,
  'CREATE INDEX IF NOT EXISTS idx_knowledge_f_top ON system_knowledge USING gin (f_top)',
  'CREATE INDEX IF NOT EXISTS idx_knowledge_f_low ON system_knowledge USING gin (f_low)',
  'CREATE INDEX IF NOT EXISTS idx_tasks_f_text ON agent_tasks USING gin (f_text)',
  'CREATE INDEX IF NOT EXISTS idx_commits_f_subject ON git_commits USING gin (f_subject)',
];
let ftsReady = false;
// Apache AGE (the dedicated context-db has it): a graph "knowledge" mirrors knowledge_edges, and
// /neighbours walks it in Cypher. Without AGE, /neighbours walks the same edges with a
// recursive CTE: the relational table stays the source of truth either way.
let ageReady = false;
let graphHash = '';

// Placeholders for one query: add(value) returns "$n".
function paramList() {
  const values = [];
  return { values, add(v) { values.push(v); return `$${values.length}`; } };
}

// The request's words as typed (lower case, accents kept) next to their accent-free form.
function termsAsTyped(q, terms) {
  const typed = new Map();
  for (const w of String(q || '').toLowerCase().replace(/[%_\\]/g, ' ').split(/\s+/)) {
    const n = normJs(w);
    if (n.length >= 2 && !typed.has(n)) typed.set(n, w);
  }
  return terms.map((t) => ({ norm: t, raw: typed.get(t) || t }));
}

// A term's tsquery: its Portuguese or English stem, as typed or without accents; terms of 6+
// letters also match by substring in summary, id and keywords (faltasDoPeriodo holds "periodo").
// Every placeholder a query adds must be used by it (Postgres cannot type an unused one).
function ftsTerm(P, t) {
  const a = P.add(t.raw);
  const b = P.add(t.norm);
  return `(plainto_tsquery('portuguese'::regconfig, ${a}::text) || plainto_tsquery('portuguese'::regconfig, ${b}::text) || `
    + `plainto_tsquery('english'::regconfig, ${a}::text) || plainto_tsquery('english'::regconfig, ${b}::text))`;
}
const substring = (P, column, t, min) => (t.norm.length >= min ? ` OR ${column} LIKE ${P.add(`%${t.norm}%`)}` : '');

// How much a word is worth by how rare it is in the live base: a word in ~20 rows weighs 1, in
// a tenth of the base ~0.5, in half of it 0.15 ("louza", "plano"). Loose common words no
// longer add up to a hit.
function weightOf(n, df) {
  return Math.min(1.5, Math.max(0.15, Math.log(n / Math.max(df, 1)) / Math.log(Math.max(n / 20, 2))));
}

// ISO strings on the wire, so the output matches the local SQLite adapter; the internal
// search columns never leave the server.
function iso(row) {
  for (const k of ['n_top', 'n_mid', 'n_low', 'n_text', 'n_subject', 'n_files', 'n_body', 'f_top', 'f_mid', 'f_low', 'f_text', 'f_subject', 'f_body', 'embedding', 'embedding_hash', 'embedding_v']) delete row[k];
  for (const k of ['updated_at', 'created_at']) {
    if (row[k] instanceof Date) row[k] = row[k].toISOString();
  }
  return row;
}

function send(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function authorized(req) {
  const header = req.headers.authorization || '';
  const given = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(given);
  const b = Buffer.from(TOKEN);
  // timingSafeEqual throws on length mismatch, so compare hashes of equal size.
  return crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new HttpError(413, 'Payload too large (max 1 MB)');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function requireProject(url, body) {
  const project = url.searchParams.get('project') || body?.project_id;
  if (!project) throw new HttpError(400, 'Missing "project" query parameter');
  return project;
}

// Search compares lower-case text without accents on both sides; translate() maps
// one character to one character, so positions in the original text still line up.
const ACCENTED = 'áàâãäåéèêëíìîïóòôõöúùûüçñ';
const PLAIN = 'aaaaaaeeeeiiiiooooouuuucn';
const norm = (column) => `translate(lower(coalesce(${column}, '')), '${ACCENTED}', '${PLAIN}')`;
const normJs = (text) => String(text || '').toLowerCase().replace(/[^\x00-\x7f]/g, (c) => {
  const i = ACCENTED.indexOf(c);
  return i >= 0 ? PLAIN[i] : c;
});

function searchTerms(q) {
  const terms = normJs(q).replace(/[%_\\]/g, ' ').split(/\s+/).filter((t) => t.length >= 2);
  return [...new Set(terms)].slice(0, 8);
}

function snippet(text, terms, width = 160) {
  const plain = normJs(text);
  const at = Math.min(...terms.map((t) => plain.indexOf(t)).filter((i) => i >= 0));
  if (!Number.isFinite(at)) return null;
  const start = Math.max(0, at - 40);
  return (start ? '…' : '') + String(text).slice(start, start + width).replace(/\s+/g, ' ').trim() + '…';
}

// Keywords arrive as a list or a comma-separated string; stored as one short line.
function normalizeKeywords(value) {
  if (value == null || value === '') return null;
  const list = (Array.isArray(value) ? value : String(value).split(','))
    .map((k) => String(k).trim().toLowerCase()).filter(Boolean);
  const unique = [...new Set(list)].join(', ');
  return unique.slice(0, 300) || null;
}

// A row's details, ready to read: no migration banners or merge markers, no YAML front matter of
// migrated notes, no markdown emphasis, one line, ~450 chars. With the search terms, the window
// opens at the sentence holding the first term found past the start (the part the request is
// about), not at the start of the details.
export function excerpt(details, max = 450, terms = []) {
  const text = String(details || '')
    .replace(/\r\n/g, '\n')
    .replace(/^Migrated from the Claude Code memory \([^)]*\) on [^\n]*$/gm, '')
    .replace(/^--- merged from \S+ on [^\n]*$/gm, '')
    .replace(/^---[ \t]*\n[\s\S]*?\n---[ \t]*$/m, '')
    .replace(/\*\*|^#+[ \t]*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  if (text.length <= max) return text;
  const plain = normJs(text);
  const hits = terms.map((t) => plain.indexOf(t)).filter((i) => i >= 0);
  const at = hits.length ? Math.min(...hits) : -1;
  if (at < max * 0.6) return `${text.slice(0, max - 1)}…`;
  // Back to the start of the sentence (at most 150 chars), so a condition or negation stays.
  const before = text.slice(Math.max(0, at - 150), at);
  const cut = Math.max(before.lastIndexOf('. '), before.lastIndexOf('; '));
  const start = cut >= 0 ? at - before.length + cut + 2 : Math.max(0, at - 60);
  const body = text.slice(start, start + max - 2);
  return `…${body}${start + max - 2 < text.length ? '…' : ''}`;
}

function normalizePaths(list) {
  return [...new Set((Array.isArray(list) ? list : String(list || '').split(','))
    .map((p) => String(p).trim().replace(/\\/g, '/').replace(/:\d+(:\d+)?$/, '').toLowerCase())
    .filter((p) => p.length >= 4 && p.length <= 200))];
}

// Rows of the same project that share the new row's rarer words (IDF-weighted Jaccard over
// summary, keywords and feature). Calibrated 16/10/2026 on 12 merged pairs: the semantic
// vectors could not tell duplicates from ordinary neighbours (0.83-0.87 vs 0.92), the word
// overlap put the right row first in 7 and in the top 3 in 9. A hint for the agent, not a verdict.
const SIMILAR_MIN = Number(process.env.SIMILAR_MIN || 0.18);
const STOP = new Set('the and for with from that this when into only then than have has was were are not but its via per one two all any each also more most must does para com sem que dos das nos nas uma por pelo pela como mais'.split(' '));
const wordsOf = (r) => new Set(normJs(`${r.summary || ''} ${r.keywords || ''} ${r.feature || ''}`)
  .split(/[^a-z0-9_]+/).filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w)));

async function similarRows(project, row, exclude) {
  const { rows } = await pool.query(
    `SELECT id, summary, keywords, feature FROM system_knowledge
      WHERE project_id = $1 AND phase <> 'deprioritized' AND module NOT IN ('rules', 'hygiene')
        AND summary NOT LIKE 'Discovered module %'`,
    [project]
  );
  const others = rows.filter((r) => r.id !== row.id && !exclude.has(r.id)).map((r) => ({ r, w: wordsOf(r) }));
  const mine = wordsOf(row);
  if (!mine.size || !others.length) return [];
  const df = new Map();
  for (const { w } of others) for (const x of w) df.set(x, (df.get(x) || 0) + 1);
  const idf = (x) => Math.log((others.length + 1) / ((df.get(x) || 0) + 1));
  return others
    .map(({ r, w }) => {
      let inter = 0;
      let union = 0;
      for (const x of new Set([...mine, ...w])) {
        const v = idf(x);
        union += v;
        if (mine.has(x) && w.has(x)) inter += v;
      }
      return { id: r.id, summary: r.summary.length > 110 ? `${r.summary.slice(0, 109)}…` : r.summary, score: union ? inter / union : 0 };
    })
    .filter((x) => x.score >= SIMILAR_MIN)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)
    .map((x) => ({ ...x, score: Math.round(x.score * 100) / 100 }));
}

const EDGE_KINDS = ['depends_on', 'contradicts', 'refers_to', 'calls', 'notifies', 'auth_via', 'stores_in', 'runs_on', 'deploys_via'];
// "from depends on to" kinds: what /impact walks backwards (who is affected if `to` changes).
const DEP_KINDS = ['depends_on', 'calls', 'notifies', 'auth_via', 'stores_in', 'runs_on', 'deploys_via'];

// "depends_on:ID, contradicts:project/ID" or [{ kind, to }] -> [{ kind, project, id }].
function linksList(value, project) {
  const list = Array.isArray(value) ? value : String(value || '').split(',');
  return list.map((v) => (typeof v === 'string' ? { text: v.trim() } : { text: `${v.kind}:${v.to}`, detail: v.detail }))
    .filter((v) => v.text).map(({ text, detail }) => {
      const [kind, target] = text.split(':', 2).map((x) => x.trim());
      if (!EDGE_KINDS.includes(kind) || !target) throw new HttpError(400, `Invalid link "${text}": use ${EDGE_KINDS.join('|')}:<ID or project/ID>`);
      const [p, id] = target.includes('/') ? target.split('/', 2) : [project, target];
      return { kind, project: p, id, detail: detail ? String(detail).slice(0, 300) : null };
    });
}

async function addEdge(from, kind, to, detail = null) {
  await pool.query(
    `INSERT INTO knowledge_edges (from_project, from_id, kind, to_project, to_id, detail) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (from_project, from_id, kind, to_project, to_id) DO UPDATE SET detail = coalesce(EXCLUDED.detail, knowledge_edges.detail)`,
    [from.project, from.id, kind, to.project, to.id, detail]
  );
}

// One hop from the given rows: live neighbours by depends_on or contradicts in either
// direction, and the rows they cite (refers_to out); "cited by" stays out (17/10/2026: rows
// naming a hit's ID in passing filled the prompt with unrelated notes).
async function relatedTo(rows, max = 3) {
  if (!rows.length) return [];
  const keys = rows.map((r) => `${r.project_id}|${r.id}`);
  const { rows: found } = await pool.query(
    `SELECT e.from_project || '|' || e.from_id AS src, 'out' AS dir, e.kind, e.detail, k.project_id, k.id, k.summary, k.phase
       FROM knowledge_edges e JOIN system_knowledge k ON k.project_id = e.to_project AND k.id = e.to_id
      WHERE e.from_project || '|' || e.from_id = ANY($1) AND e.kind <> 'supersedes'
     UNION ALL
     SELECT e.to_project || '|' || e.to_id AS src, 'in' AS dir, e.kind, e.detail, k.project_id, k.id, k.summary, k.phase
       FROM knowledge_edges e JOIN system_knowledge k ON k.project_id = e.from_project AND k.id = e.from_id
      WHERE e.to_project || '|' || e.to_id = ANY($1) AND e.kind NOT IN ('supersedes', 'refers_to')`,
    [keys]
  );
  const shown = new Set(keys);
  const out = [];
  // Order: the best row's neighbours first, contradictions before dependencies before citations.
  const rank = { contradicts: 0, depends_on: 1, calls: 1, notifies: 1, auth_via: 1, stores_in: 2, runs_on: 2, deploys_via: 2, refers_to: 3 };
  for (const key of keys) {
    for (const r of found.filter((f) => f.src === key && f.phase !== 'deprioritized').sort((a, b) => rank[a.kind] - rank[b.kind])) {
      const k = `${r.project_id}|${r.id}`;
      if (shown.has(k) || out.length >= max) continue;
      shown.add(k);
      out.push({ for: key, dir: r.dir, kind: r.kind, detail: r.detail || undefined, project_id: r.project_id, id: r.id, summary: r.summary });
    }
  }
  return out;
}

// Open debts and pending items whose linked files got a commit after the note was last
// written: maybe fixed or changed since (the 16/10 A/B found a debt fixed weeks before and
// still open). Implemented behaviours and decisions are left alone: their files change all
// the time. Cached for five minutes.
let staleCache = { at: 0, map: new Map() };
async function staleNotes() {
  if (Date.now() - staleCache.at < 5 * 60_000) return staleCache.map;
  const [{ rows: notes }, { rows: commits }] = await Promise.all([
    pool.query(`SELECT project_id, id, updated_at, paths FROM system_knowledge
                 WHERE paths IS NOT NULL AND cardinality(paths) > 0 AND module <> 'drafts'
                   AND (phase IN ('queued', 'in_progress') OR (knowledge_type = 'technical_debt' AND phase <> 'implemented' AND phase <> 'deprioritized'))`),
    pool.query(`SELECT repo, sha, project_id, committed_at, subject, files FROM git_commits
                 WHERE files IS NOT NULL AND committed_at > now() - interval '180 days'`),
  ]);
  const byName = new Map();
  for (const c of commits) {
    for (const f of String(c.files).toLowerCase().split(' ')) {
      const name = f.split('/').pop();
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push({ file: f, c });
    }
  }
  const map = new Map();
  for (const n of notes) {
    let best = null;
    for (const p of n.paths) {
      for (const { file, c } of byName.get(p.split('/').pop()) || []) {
        if (!(file === p || file.endsWith(`/${p}`))) continue;
        if (!['projetos', 'global'].includes(n.project_id) && c.project_id !== n.project_id) continue;
        if (c.committed_at <= n.updated_at) continue;
        if (!best || c.committed_at > best.committed_at) best = c;
      }
    }
    if (best) {
      map.set(`${n.project_id}|${n.id}`, {
        repo: best.repo, sha: best.sha.slice(0, 7), date: best.committed_at.toISOString().slice(0, 10), subject: best.subject.slice(0, 100),
      });
    }
  }
  staleCache = { at: Date.now(), map };
  return map;
}

// AGE needs its library loaded and its catalog first on the path, per connection: one client,
// one transaction, SET LOCAL so the pooled connection goes back as it was.
async function withAge(fn) {
  const c = await pool.connect();
  try {
    // The API role may not LOAD (superuser only): the dedicated db preloads AGE per session
    // (session_preload_libraries), so a refused LOAD is fine.
    await c.query("LOAD 'age'").catch(() => {});
    await c.query('BEGIN');
    await c.query('SET LOCAL search_path = ag_catalog, "$user", public');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

const SAFE_KEY = /^[\w-]+\|[\w.-]+$/;
// Rebuilds the graph when the edges changed (they are few: hundreds): drop the vertices and
// edges, recreate them from knowledge_edges. Keys and kinds are validated before going into
// the Cypher text (AGE takes no parameters inside a CREATE pattern).
async function syncGraph() {
  if (!ageReady) return;
  const { rows: edges } = await pool.query(
    `SELECT from_project || '|' || from_id AS a, kind, to_project || '|' || to_id AS b FROM knowledge_edges ORDER BY 1, 2, 3`
  );
  const hash = crypto.createHash('sha1').update(JSON.stringify(edges)).digest('hex');
  if (hash === graphHash) return;
  await withAge(async (c) => {
    await c.query("SELECT * FROM cypher('knowledge', $$ MATCH (n) DETACH DELETE n $$) AS (r agtype)");
    for (const e of edges) {
      if (!SAFE_KEY.test(e.a) || !SAFE_KEY.test(e.b) || !['supersedes', ...EDGE_KINDS].includes(e.kind)) continue;
      await c.query(`SELECT * FROM cypher('knowledge', $$ MERGE (a:Row {key: '${e.a}'}) MERGE (b:Row {key: '${e.b}'}) CREATE (a)-[:${e.kind}]->(b) $$) AS (r agtype)`);
      // AGE takes no [:a|b*] alternation: dependency edges get a :dep twin that /impact walks.
      if (DEP_KINDS.includes(e.kind)) {
        await c.query(`SELECT * FROM cypher('knowledge', $$ MATCH (a:Row {key: '${e.a}'}), (b:Row {key: '${e.b}'}) CREATE (a)-[:dep]->(b) $$) AS (r agtype)`);
      }
    }
  });
  graphHash = hash;
  console.log(`[graph] ${edges.length} edges mirrored`);
}

// "ID", "project/ID", a list or "a, b" -> [{ project, id }].
function supersededList(value, project, ownId) {
  const list = Array.isArray(value) ? value : String(value || '').split(',');
  return [...new Map(list.map((v) => String(v).trim()).filter(Boolean).map((v) => {
    const [p, id] = v.includes('/') ? v.split('/', 2) : [project, v];
    return [`${p}/${id}`, { project: p, id }];
  })).values()].filter((x) => !(x.id === ownId && x.project === project));
}

function oneOf(value, allowed, field) {
  if (!allowed.includes(value)) {
    throw new HttpError(400, `Invalid ${field} "${value}". Allowed: ${allowed.join(', ')}`);
  }
}


// Word search over the n_* columns (no full-text columns): substring LIKE, whole words for
// terms of up to 3 letters. Kept as the fallback of ftsSearch.
async function likeSearch(terms, projects, limit, live, commitsWanted) {
  // Each column is lowered and stripped of accents ONCE per row (the n_* columns of the
  // inner query), not once per word: with six words the per-word version took 2.6 s.
  // Terms of up to 3 letters ("ia", "rh", "pix") must be whole words: as substrings they hit
  // half the base ("ia" inside "familia"). Longer ones still match inside words (renova ->
  // renovacao), the cheap stemming the Portuguese keywords rely on.
  const whole = terms.map((t) => t.length <= 3);
  const termParam = (t, i) => (whole[i] ? `(^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)` : `%${t}%`);
  const params = terms.map(termParam);
  const has = (column, i) => (whole[i] ? `${column} ~ $${i + 1}` : `${column} LIKE $${i + 1}`);
  const hits = terms.map((_, i) => `(${has('n_top', i)} OR ${has('n_mid', i)} OR ${has('n_low', i)})::int`).join(' + ');
  const score = terms.map((_, i) =>
    `CASE WHEN ${has('n_top', i)} THEN 3 WHEN ${has('n_mid', i)} THEN 2 WHEN ${has('n_low', i)} THEN 1 ELSE 0 END`).join(' + ');
  let scope = '';
  if (projects.length) {
    params.push(projects);
    scope = `AND project_id = ANY($${params.length})`;
  }
  params.push(limit);

  const taskParams = terms.map(termParam);
  const taskHits = terms.map((_, i) => `(${has('n_text', i)})::int`).join(' + ');
  let taskScope = '';
  if (projects.length) {
    taskParams.push(projects);
    taskScope = `AND project_id = ANY($${taskParams.length})`;
  }
  const commitParams = terms.map(termParam);
  const commitHits = terms.map((_, i) => `(${has('n_subject', i)} OR ${has('n_files', i)} OR ${has('n_body', i)})::int`).join(' + ');
  const commitScore = terms.map((_, i) =>
    `CASE WHEN ${has('n_subject', i)} THEN 3 WHEN ${has('n_files', i)} THEN 2 WHEN ${has('n_body', i)} THEN 1 ELSE 0 END`).join(' + ');
  let commitScope = '';
  if (projects.length) {
    commitParams.push(projects);
    commitScope = `AND project_id = ANY($${commitParams.length})`;
  }
  commitParams.push(commitsWanted);
  return Promise.all([
    pool.query(
      `SELECT * FROM (
         SELECT id, project_id, module, feature, knowledge_type, phase, tasks_progress, summary, details, keywords, updated_at, uses,
                (${hits}) AS hits, (${score}) AS score
           FROM ${storedSearchColumns ? `(SELECT * FROM system_knowledge WHERE true ${scope} ${live})` : `(SELECT *,
                        ${norm("summary || ' ' || id || ' ' || coalesce(keywords, '')")} AS n_top,
                        ${norm("module || ' ' || feature")} AS n_mid,
                        ${norm('details')} AS n_low
                   FROM system_knowledge
                  WHERE true ${scope} ${live} OFFSET 0)`} n) k
        WHERE hits > 0
        ORDER BY score DESC, hits DESC, updated_at DESC
        LIMIT $${params.length}`,
      params
    ),
    pool.query(
      `SELECT * FROM (
         SELECT id, project_id, module, task_description, status, current_step, created_at, updated_at, (${taskHits}) AS hits
           FROM ${storedSearchColumns ? `(SELECT * FROM agent_tasks WHERE true ${taskScope})` : `(SELECT *, ${norm("task_description || ' ' || coalesce(current_step, '')")} AS n_text
                   FROM agent_tasks
                  WHERE true ${taskScope} OFFSET 0)`} n) t
        WHERE hits > 0
        ORDER BY hits DESC, updated_at DESC
        LIMIT 5`,
      taskParams
    ),
    commitsWanted
      ? pool.query(
        `SELECT * FROM (
           SELECT repo, sha, project_id, committed_at, subject, files, (${commitHits}) AS hits, (${commitScore}) AS score
             FROM git_commits WHERE true ${commitScope}) c
          WHERE hits > 0
          ORDER BY score DESC, hits DESC, committed_at DESC
          LIMIT $${commitParams.length}`,
        commitParams
      ).catch((err) => { console.error('[search] commits failed:', err.message); return { rows: [] }; })
      : { rows: [] },
  ]);
}

// Drafts whose words match the request: half the request's words or more, by full text.
async function draftsFor(url, terms, projects, max) {
  const typed = termsAsTyped(url.searchParams.get('q'), terms);
  const P = paramList();
  const hit = typed.map((t) => {
    const tsq = ftsTerm(P, t);
    return `(f_top @@ ${tsq} OR f_low @@ ${tsq})::int`;
  });
  const scope = projects.length ? `AND project_id = ANY(${P.add(projects)})` : '';
  const need = Math.max(2, Math.ceil(terms.length / 2));
  const { rows } = await pool.query(
    `SELECT * FROM (SELECT project_id, id, summary, paths, updated_at, (${hit.join(' + ')}) AS hits
                      FROM system_knowledge WHERE module = 'drafts' AND phase <> 'deprioritized' ${scope}) d
      WHERE hits >= ${need} ORDER BY hits DESC, updated_at DESC LIMIT ${max}`,
    P.values
  );
  return rows.map(iso);
}

// Full-text search (FTS_DDL): a term counts 3 in summary, id or keywords, 2 in module or
// feature, 1 in details, times its rarity weight; strong = terms of weight >= 0.4 found in
// summary, id or keywords (the prompt hook's excerpt test). Weights come from the live base.
async function ftsSearch(url, terms, projects, limit, live, commitsWanted) {
  const typed = termsAsTyped(url.searchParams.get('q'), terms);
  const knowledgePreds = (P) => typed.map((t) => {
    const tsq = ftsTerm(P, t);
    return { top: `(f_top @@ ${tsq}${substring(P, 'n_top', t, 6)})`, mid: `f_mid @@ ${tsq}`, low: `f_low @@ ${tsq}` };
  });
  const taskPreds = (P) => typed.map((t) => ({ text: `f_text @@ ${ftsTerm(P, t)}` }));
  const commitPreds = (P) => typed.map((t) => {
    const tsq = ftsTerm(P, t);
    return {
      subject: `(f_subject @@ ${tsq}${substring(P, 'n_subject', t, 6)})`,
      files: t.norm.length >= 4 ? `n_files LIKE ${P.add(`%${t.norm}%`)}` : 'false',
      body: `f_body @@ ${tsq}`,
    };
  });

  const P0 = paramList();
  const p0 = knowledgePreds(P0);
  const { rows: [df] } = await pool.query(
    `SELECT count(*)::int AS n, ${p0.map((p, i) => `count(*) FILTER (WHERE ${p.top} OR ${p.mid} OR ${p.low})::int AS d${i}`).join(', ')}
       FROM system_knowledge WHERE phase <> 'deprioritized' AND module <> 'drafts'`,
    P0.values
  );
  const w = typed.map((_, i) => weightOf(df.n, df[`d${i}`]));
  const W = (i) => w[i].toFixed(3);

  const PK = paramList();
  const pk = knowledgePreds(PK);
  const kScope = projects.length ? `AND project_id = ANY(${PK.add(projects)})` : '';
  const kLimit = PK.add(Math.min(limit * 3, 50));
  const PT = paramList();
  const pt = taskPreds(PT);
  const tScope = projects.length ? `AND project_id = ANY(${PT.add(projects)})` : '';
  const PC = paramList();
  const pc = commitPreds(PC);
  // ?commit_projects=a,b: commits from the products the request is about, even when the rows
  // span every project (17/10/2026: commits of other products were the noise that remained).
  const commitProjects = (url.searchParams.get('commit_projects') || '').split(',').map((p) => p.trim()).filter(Boolean);
  const cProjects = commitProjects.length ? commitProjects : projects;
  const cScope = cProjects.length ? `AND project_id = ANY(${PC.add(cProjects)})` : '';
  const cLimit = PC.add(Math.min(commitsWanted * 3, 30));

  return Promise.all([
    pool.query(
      `SELECT * FROM (
         SELECT id, project_id, module, feature, knowledge_type, phase, tasks_progress, summary, details, keywords, updated_at, uses,
                (${pk.map((p) => `(${p.top} OR ${p.mid} OR ${p.low})::int`).join(' + ')}) AS hits,
                round((${pk.map((p, i) => `CASE WHEN ${p.top} THEN 3 WHEN ${p.mid} THEN 2 WHEN ${p.low} THEN 1 ELSE 0 END * ${W(i)}`).join(' + ')})::numeric, 2)::float8 AS score,
                (${pk.map((p, i) => (w[i] >= 0.4 ? `(${p.top})::int` : '0')).join(' + ')}) AS strong
           FROM system_knowledge WHERE true ${kScope} ${live}) k
        WHERE hits > 0
        ORDER BY score DESC, hits DESC, updated_at DESC
        LIMIT ${kLimit}`,
      PK.values
    ),
    pool.query(
      `SELECT * FROM (
         SELECT id, project_id, module, task_description, status, current_step, created_at, updated_at,
                (${pt.map((p) => `(${p.text})::int`).join(' + ')}) AS hits
           FROM agent_tasks WHERE true ${tScope}) t
        WHERE hits > 0
        ORDER BY hits DESC, updated_at DESC
        LIMIT 5`,
      PT.values
    ),
    commitsWanted
      ? pool.query(
        `SELECT * FROM (
           SELECT repo, sha, project_id, committed_at, subject, files,
                  (${pc.map((p) => `(${p.subject} OR ${p.files} OR ${p.body})::int`).join(' + ')}) AS hits,
                  round((${pc.map((p, i) => `CASE WHEN ${p.subject} THEN 3 WHEN ${p.files} THEN 2 WHEN ${p.body} THEN 1 ELSE 0 END * ${W(i)}`).join(' + ')})::numeric, 2)::float8 AS score
             FROM git_commits WHERE true ${cScope}) c
          WHERE hits > 0
          ORDER BY score DESC, hits DESC, committed_at DESC
          LIMIT ${cLimit}`,
        PC.values
      ).catch((err) => { console.error('[search] commits failed:', err.message); return { rows: [] }; })
      : { rows: [] },
  ]);
}

const routes = {
  async 'GET /modules'(_req, url) {
    const project = requireProject(url);
    const { rows } = await pool.query(
      `SELECT module,
              COUNT(*)::int AS total_count,
              COUNT(*) FILTER (WHERE phase = 'in_progress')::int AS in_progress_count,
              COUNT(*) FILTER (WHERE phase = 'implemented')::int AS implemented_count
         FROM system_knowledge
        WHERE project_id = $1
        GROUP BY module
        ORDER BY module ASC`,
      [project]
    );
    return rows;
  },

  async 'GET /query'(_req, url) {
    const project = requireProject(url);
    const filters = ['project_id = $1'];
    const params = [project];
    for (const [param, column] of [['module', 'module'], ['phase', 'phase'], ['type', 'knowledge_type']]) {
      const value = url.searchParams.get(param);
      if (value) {
        params.push(value);
        filters.push(`${column} = $${params.length}`);
      }
    }
    const { rows } = await pool.query(
      `SELECT id, project_id, module, feature, knowledge_type, phase, tasks_progress, summary, updated_at
         FROM system_knowledge
        WHERE ${filters.join(' AND ')}
        ORDER BY updated_at DESC`,
      params
    );
    return rows.map(iso);
  },

  async 'GET /knowledge/:id'(_req, url, params) {
    const project = requireProject(url);
    const { rows } = await pool.query(
      `SELECT * FROM system_knowledge WHERE id = $1 AND project_id = $2`,
      [params.id, project]
    );
    if (!rows.length) throw new HttpError(404, `Record "${params.id}" not found in project "${project}"`);
    // Opening a note counts as a use (?count=0 for reads that are not an agent looking something up).
    if (url.searchParams.get('count') !== '0') {
      pool.query('UPDATE system_knowledge SET uses = uses + 1, last_used_at = now() WHERE id = $1 AND project_id = $2', [params.id, project])
        .catch((err) => console.error('[uses] update failed:', err.message));
    }
    const { rows: links } = await pool.query(
      `SELECT 'out' AS dir, e.kind, e.detail, k.project_id, k.id, k.summary, k.phase FROM knowledge_edges e
         JOIN system_knowledge k ON k.project_id = e.to_project AND k.id = e.to_id
        WHERE e.from_project = $2 AND e.from_id = $1
       UNION ALL
       SELECT 'in' AS dir, e.kind, e.detail, k.project_id, k.id, k.summary, k.phase FROM knowledge_edges e
         JOIN system_knowledge k ON k.project_id = e.from_project AND k.id = e.from_id
        WHERE e.to_project = $2 AND e.to_id = $1`,
      [params.id, project]
    );
    const stale = (await staleNotes().catch(() => new Map())).get(`${project}|${params.id}`);
    return iso({ ...rows[0], ...(links.length ? { links } : {}), ...(stale ? { stale } : {}) });
  },

  async 'POST /upsert'(req, url) {
    const body = await readJson(req);
    const project = requireProject(url, body);
    const { id, module, feature, summary } = body;
    if (!id || !module || !feature || !summary) {
      throw new HttpError(400, 'Fields id, module, feature and summary are required');
    }
    if (summary.length > 250) {
      throw new HttpError(400, `Summary exceeds maximum limit of 250 characters (got ${summary.length}). Please keep summaries concise in English to minimize token consumption.`);
    }
    linksList(body.links, project);
    const knowledgeType = body.knowledge_type;
    const phase = body.phase;
    oneOf(knowledgeType, KNOWLEDGE_TYPES, 'knowledge_type');
    oneOf(phase, PHASES, 'phase');
    const progress = body.tasks_progress || null;
    if (progress && !/^\d{1,3}\/\d{1,3}$/.test(progress)) {
      throw new HttpError(400, `Invalid tasks_progress "${progress}". Expected format XX/YY.`);
    }

    const { rows } = await pool.query(
      `INSERT INTO system_knowledge (id, project_id, module, feature, knowledge_type, phase, tasks_progress, summary, details, keywords, updated_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
       ON CONFLICT (id) DO UPDATE SET
            project_id = EXCLUDED.project_id,
            module = EXCLUDED.module,
            feature = EXCLUDED.feature,
            knowledge_type = EXCLUDED.knowledge_type,
            phase = EXCLUDED.phase,
            tasks_progress = EXCLUDED.tasks_progress,
            summary = EXCLUDED.summary,
            details = EXCLUDED.details,
            -- An upsert without keywords keeps the ones already there.
            keywords = COALESCE(EXCLUDED.keywords, system_knowledge.keywords),
            updated_at = now()
        RETURNING (xmax = 0) AS inserted`,
      [id, project, module, feature, knowledgeType, phase, progress, summary, body.details || null, normalizeKeywords(body.keywords)]
    );
    const inserted = rows[0].inserted;
    staleCache.at = 0; // the note's updated_at moved: it may no longer be stale

    // supersedes: the rows this one replaces leave search (deprioritized, a note in their
    // details), and their file links move to the new row. updated_at stays as it was.
    const replaces = supersededList(body.supersedes, project, id);
    const superseded = [];
    const missing = [];
    for (const old of replaces) {
      const { rows: gone } = await pool.query(
        `UPDATE system_knowledge
            SET phase = 'deprioritized',
                details = coalesce(details || E'\n\n', '') || $3
          WHERE id = $1 AND project_id = $2 AND phase <> 'deprioritized'
          RETURNING paths`,
        [old.id, old.project, `Superseded by ${project}/${id} on ${new Date().toISOString().slice(0, 10)}.`]
      );
      if (!gone.length) { missing.push(`${old.project}/${old.id}`); continue; }
      superseded.push(`${old.project}/${old.id}`);
      await addEdge({ project, id }, 'supersedes', old);
      if (gone[0].paths?.length) {
        await pool.query(
          `UPDATE system_knowledge SET paths = ARRAY(SELECT DISTINCT unnest(coalesce(paths, '{}') || $1::text[])) WHERE id = $2`,
          [gone[0].paths, id]
        );
      }
    }

    // links: typed edges to other rows ("depends_on:ID, contradicts:project/ID").
    const linked = [];
    for (const link of linksList(body.links, project)) {
      const { rowCount } = await pool.query('SELECT 1 FROM system_knowledge WHERE id = $1 AND project_id = $2', [link.id, link.project]);
      if (!rowCount) { missing.push(`${link.project}/${link.id}`); continue; }
      await addEdge({ project, id }, link.kind, link, link.detail);
      linked.push(`${link.kind}:${link.project}/${link.id}`);
    }

    // A new row that looks like existing ones says so: maybe it should have updated one of them.
    let similar = [];
    if (inserted && !body.no_similar) {
      try {
        similar = await similarRows(project, { id, summary, keywords: body.keywords, feature },
          new Set(replaces.filter((r) => r.project === project).map((r) => r.id)));
      } catch (err) {
        console.error('[upsert] similar rows failed:', err.message);
      }
    }
    return {
      status: 'ok', id, action: inserted ? 'inserted' : 'updated',
      ...(superseded.length ? { superseded } : {}),
      ...(linked.length ? { linked } : {}),
      ...(missing.length ? { supersedes_missing: missing } : {}),
      ...(similar.length ? { similar } : {}),
    };
  },

  // Sets only the keywords of existing rows, without touching updated_at (the
  // hygiene report reads updated_at to find stale work): { items: [{ id, keywords }] }.
  async 'POST /keywords'(req, url) {
    const body = await readJson(req);
    const project = requireProject(url, body);
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length || items.length > 500) throw new HttpError(400, 'Send 1 to 500 items as { items: [{ id, keywords }] }');
    let updated = 0;
    const missing = [];
    for (const item of items) {
      const { rowCount } = await pool.query(
        'UPDATE system_knowledge SET keywords = $1 WHERE id = $2 AND project_id = $3',
        [normalizeKeywords(item.keywords), item.id, project]
      );
      if (rowCount) updated += rowCount;
      else missing.push(item.id);
    }
    return { status: 'ok', updated, missing };
  },

  // What changed in the base lately, for the session-start hook: per-project counts, a few rows
  // (decisions and debts first, at most 2 per project) and the drafts still to confirm.
  // Rows bulk-migrated from the old Claude Code memory are not news.
  async 'GET /digest'(_req, url) {
    const projects = (url.searchParams.get('project') || '').split(',').map((p) => p.trim()).filter(Boolean);
    const days = Math.min(Math.max(Number(url.searchParams.get('days') || 7) || 7, 1), 60);
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 8) || 8, 1), 30);
    const params = [days];
    let scope = '';
    if (projects.length) {
      params.push(projects);
      scope = 'AND project_id = ANY($2)';
    }
    const [changed, drafts] = await Promise.all([
      pool.query(
        `SELECT project_id, id, module, knowledge_type, phase, tasks_progress, summary, updated_at
           FROM system_knowledge
          WHERE updated_at > now() - make_interval(days => $1::int) AND phase <> 'deprioritized'
            AND module NOT IN ('rules', 'hygiene', 'drafts', 'mapa') AND summary NOT LIKE 'Discovered module %'
            AND coalesce(details, '') NOT LIKE 'Migrated from the Claude Code memory%' ${scope}
          ORDER BY updated_at DESC`,
        params
      ),
      pool.query(
        `SELECT project_id, id, feature, summary, paths, updated_at, count(*) OVER () AS total
           FROM system_knowledge
          WHERE module = 'drafts' AND phase <> 'deprioritized' ${scope.replace('$2', '$1')}
          ORDER BY updated_at DESC
          LIMIT 5`,
        projects.length ? [projects] : []
      ),
    ]);
    const counts = {};
    for (const r of changed.rows) counts[r.project_id] = (counts[r.project_id] || 0) + 1;
    const rank = { architecture_decision: 0, technical_debt: 1, current_behavior: 2, future_revision: 3, system_model: 4 };
    const perProject = {};
    const picked = [];
    for (const r of [...changed.rows].sort((a, b) => (rank[a.knowledge_type] ?? 5) - (rank[b.knowledge_type] ?? 5) || b.updated_at - a.updated_at)) {
      if (picked.length >= limit) break;
      if ((perProject[r.project_id] || 0) >= 2) continue;
      perProject[r.project_id] = (perProject[r.project_id] || 0) + 1;
      picked.push(r);
    }
    picked.sort((a, b) => b.updated_at - a.updated_at);
    return {
      days,
      counts: Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1])),
      changed: picked.map(iso),
      drafts: drafts.rows.map(({ total, ...r }) => iso(r)),
      drafts_total: Number(drafts.rows[0]?.total || 0),
    };
  },

  // Bulk edges (the map import): { items: [{ from, kind, to, detail }] }, from/to as ID or
  // project/ID (default ?project=). Both rows must exist; missing ones are listed.
  async 'POST /edges'(req, url) {
    const body = await readJson(req);
    const project = requireProject(url, body);
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length || items.length > 1000) throw new HttpError(400, 'Send 1 to 1000 items as { items: [{ from, kind, to, detail }] }');
    const ref = (v) => { const [p, id] = String(v || '').includes('/') ? String(v).split('/', 2) : [project, String(v || '')]; return { project: p, id }; };
    const exists = async (r) => (await pool.query('SELECT 1 FROM system_knowledge WHERE id = $1 AND project_id = $2', [r.id, r.project])).rowCount > 0;
    let added = 0;
    const missing = [];
    for (const it of items) {
      if (!EDGE_KINDS.includes(it.kind) && it.kind !== 'supersedes') throw new HttpError(400, `Invalid kind "${it.kind}"`);
      const a = ref(it.from);
      const b = ref(it.to);
      if (!(await exists(a))) { missing.push(`${a.project}/${a.id}`); continue; }
      if (!(await exists(b))) { missing.push(`${b.project}/${b.id}`); continue; }
      await addEdge(a, it.kind, b, it.detail ? String(it.detail).slice(0, 300) : null);
      added++;
    }
    graphHash = '';
    return { status: 'ok', added, missing: [...new Set(missing)] };
  },

  // Who is affected if a row (an entity of the map) changes or breaks: everything that depends
  // on it through dependency edges (calls, notifies, auth_via, stores_in, runs_on, deploys_via,
  // depends_on), up to ?depth= hops (1-4). Cypher over AGE's :dep twins, or a recursive query.
  async 'GET /impact'(_req, url) {
    const project = requireProject(url);
    const id = url.searchParams.get('id');
    const depth = Math.min(Math.max(Number(url.searchParams.get('depth') || 3) || 3, 1), 4);
    const key = `${project}|${id}`;
    if (!id || !SAFE_KEY.test(key)) throw new HttpError(400, 'Missing or invalid "id"');
    let found;
    let engine;
    if (ageReady) {
      await syncGraph();
      found = await withAge(async (c) => (await c.query(
        `SELECT trim(both '"' from b::text) AS key, (d::text)::int AS hops FROM cypher('knowledge', $$
           MATCH p = (b:Row)-[:dep*1..${depth}]->(a:Row {key: '${key}'}) WHERE b.key <> '${key}'
           RETURN b.key, min(size(relationships(p))) $$) AS (b agtype, d agtype)`
      )).rows);
      engine = 'age';
    } else {
      found = (await pool.query(
        `WITH RECURSIVE walk(key, hops) AS (
           SELECT from_project || '|' || from_id, 1 FROM knowledge_edges WHERE to_project || '|' || to_id = $1 AND kind = ANY($3)
           UNION SELECT e.from_project || '|' || e.from_id, w.hops + 1 FROM walk w
             JOIN knowledge_edges e ON e.to_project || '|' || e.to_id = w.key AND e.kind = ANY($3) WHERE w.hops < $2)
         SELECT key, min(hops) AS hops FROM walk WHERE key <> $1 GROUP BY key`,
        [key, depth, DEP_KINDS]
      )).rows;
      engine = 'sql';
    }
    const keys = found.map((f) => f.key);
    const [{ rows }, { rows: direct }] = await Promise.all([
      keys.length ? pool.query(`SELECT project_id, id, feature, summary FROM system_knowledge WHERE project_id || '|' || id = ANY($1)`, [keys]) : { rows: [] },
      pool.query(`SELECT from_project || '|' || from_id AS key, kind, detail FROM knowledge_edges WHERE to_project || '|' || to_id = $1 AND kind = ANY($2)`, [key, DEP_KINDS]),
    ]);
    const hops = Object.fromEntries(found.map((f) => [f.key, Number(f.hops)]));
    const how = Object.fromEntries(direct.map((d) => [d.key, { kind: d.kind, detail: d.detail }]));
    return {
      engine, depth, of: key,
      affected: rows.map((r) => ({ ...r, hops: hops[`${r.project_id}|${r.id}`], ...(how[`${r.project_id}|${r.id}`] || {}) }))
        .sort((a, b) => a.hops - b.hops || a.id.localeCompare(b.id)),
    };
  },

  // Rows up to ?depth= (1-3) hops from a row, through any edge kind, either direction: the graph
  // in Cypher (AGE) when the database has it, else a recursive query over knowledge_edges.
  async 'GET /neighbours'(_req, url) {
    const project = requireProject(url);
    const id = url.searchParams.get('id');
    const depth = Math.min(Math.max(Number(url.searchParams.get('depth') || 2) || 2, 1), 3);
    const key = `${project}|${id}`;
    if (!id || !SAFE_KEY.test(key)) throw new HttpError(400, 'Missing or invalid "id"');
    let found;
    let engine;
    if (ageReady) {
      await syncGraph();
      found = await withAge(async (c) => (await c.query(
        `SELECT trim(both '"' from b::text) AS key, (d::text)::int AS hops FROM cypher('knowledge', $$
           MATCH p = (a:Row {key: '${key}'})-[*1..${depth}]-(b:Row) WHERE b.key <> '${key}'
           RETURN b.key, min(size(relationships(p))) $$) AS (b agtype, d agtype)`
      )).rows);
      engine = 'age';
    } else {
      found = (await pool.query(
        `WITH RECURSIVE e AS (
           SELECT from_project || '|' || from_id AS a, to_project || '|' || to_id AS b FROM knowledge_edges
           UNION SELECT to_project || '|' || to_id, from_project || '|' || from_id FROM knowledge_edges),
         walk(key, hops) AS (
           SELECT b, 1 FROM e WHERE a = $1
           UNION SELECT e.b, w.hops + 1 FROM walk w JOIN e ON e.a = w.key WHERE w.hops < $2)
         SELECT key, min(hops) AS hops FROM walk WHERE key <> $1 GROUP BY key`,
        [key, depth]
      )).rows;
      engine = 'sql';
    }
    const keys = found.map((f) => f.key);
    const { rows } = keys.length ? await pool.query(
      `SELECT project_id, id, knowledge_type, phase, summary FROM system_knowledge WHERE project_id || '|' || id = ANY($1)`, [keys]
    ) : { rows: [] };
    const hops = Object.fromEntries(found.map((f) => [f.key, Number(f.hops)]));
    return {
      engine, depth, from: key,
      neighbours: rows.map((r) => ({ ...r, hops: hops[`${r.project_id}|${r.id}`] })).sort((a, b) => a.hops - b.hops || a.id.localeCompare(b.id)),
    };
  },

  // The newest commit stored for a repository: where the next ingest starts.
  async 'GET /commits/last'(_req, url) {
    const repo = url.searchParams.get('repo');
    if (!repo) throw new HttpError(400, 'Missing "repo"');
    const { rows } = await pool.query('SELECT sha, committed_at FROM git_commits WHERE repo = $1 ORDER BY committed_at DESC LIMIT 1', [repo]);
    return rows[0] ? iso(rows[0]) : { sha: null };
  },

  // { repo, items: [{ sha, date, author, subject, body, files }] }; commits already stored are skipped.
  async 'POST /commits'(req, url) {
    const body = await readJson(req);
    const project = requireProject(url, body);
    const repo = String(body.repo || '').trim();
    if (!/^[\w.-]{1,100}$/.test(repo)) throw new HttpError(400, 'Invalid "repo"');
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length || items.length > 1000) throw new HttpError(400, 'Send 1 to 1000 items as { repo, items: [{ sha, date, subject }] }');
    let inserted = 0;
    let invalid = 0;
    for (const c of items) {
      if (!/^[0-9a-f]{7,40}$/.test(String(c.sha || '')) || !c.subject || Number.isNaN(Date.parse(c.date))) { invalid++; continue; }
      const files = (Array.isArray(c.files) ? c.files : []).slice(0, 60).join(' ').slice(0, 4000);
      const { rowCount } = await pool.query(
        `INSERT INTO git_commits (repo, sha, project_id, committed_at, author, subject, body, files)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT DO NOTHING`,
        [repo, c.sha, project, c.date, String(c.author || '').slice(0, 100) || null, String(c.subject).slice(0, 300),
          String(c.body || '').slice(0, 2000) || null, files || null]
      );
      inserted += rowCount;
    }
    if (inserted) staleCache.at = 0; // new commits may make open notes stale
    return { status: 'ok', inserted, skipped: items.length - inserted - invalid, invalid };
  },

  // Every live row linked to files, across projects: the edit hook keeps it as a local index.
  async 'GET /paths'() {
    const { rows } = await pool.query(
      `SELECT project_id, id, module, knowledge_type, phase, summary, paths, updated_at
         FROM system_knowledge
        WHERE paths IS NOT NULL AND cardinality(paths) > 0 AND phase <> 'deprioritized'`
    );
    const stale = await staleNotes().catch(() => new Map());
    // Drafts come flagged: the edit hook shows them as work to confirm, not as knowledge.
    return rows.map((r) => iso({ ...r, stale: stale.get(`${r.project_id}|${r.id}`), draft: r.module === 'drafts' || undefined }));
  },

  // Links rows to files: { items: [{ id, paths, mode: 'append' | 'set' }] }, updated_at unchanged.
  async 'POST /paths'(req, url) {
    const body = await readJson(req);
    const project = requireProject(url, body);
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length || items.length > 500) throw new HttpError(400, 'Send 1 to 500 items as { items: [{ id, paths }] }');
    let updated = 0;
    const missing = [];
    for (const item of items) {
      const paths = normalizePaths(item.paths);
      const sql = item.mode === 'set'
        ? 'UPDATE system_knowledge SET paths = $1 WHERE id = $2 AND project_id = $3'
        : `UPDATE system_knowledge SET paths = ARRAY(SELECT DISTINCT unnest(coalesce(paths, '{}') || $1::text[]))
            WHERE id = $2 AND project_id = $3`;
      const { rowCount } = await pool.query(sql, [paths.length ? paths : null, item.id, project]);
      if (rowCount) updated += rowCount;
      else missing.push(item.id);
    }
    staleCache.at = 0; // new file links may make open notes stale
    return { status: 'ok', updated, missing };
  },

  async 'POST /tasks/start'(req, url) {
    const body = await readJson(req);
    const project = requireProject(url, body);
    const module = body.module || 'general';
    const desc = body.desc || body.description || 'Unnamed task';
    const id = body.id || `TASK-${Date.now().toString(36).toUpperCase()}-${Math.floor(Math.random() * 1000)}`;
    await pool.query(
      `INSERT INTO agent_tasks (id, project_id, module, task_description, status, current_step)
            VALUES ($1,$2,$3,$4,'IN_PROGRESS','Task started')`,
      [id, project, module, desc]
    );
    return { status: 'IN_PROGRESS', id, module };
  },

  async 'POST /tasks/step'(req, url) {
    const body = await readJson(req);
    const project = requireProject(url, body);
    if (!body.id || !body.step) throw new HttpError(400, 'Missing id or step for tasks/step');
    const { rowCount } = await pool.query(
      `UPDATE agent_tasks SET current_step = $1, updated_at = now() WHERE id = $2 AND project_id = $3`,
      [body.step, body.id, project]
    );
    if (!rowCount) throw new HttpError(404, `Task "${body.id}" not found in project "${project}"`);
    return { status: 'ok', id: body.id, step: body.step };
  },

  async 'POST /tasks/finish'(req, url) {
    const body = await readJson(req);
    const project = requireProject(url, body);
    if (!body.id) throw new HttpError(400, 'Missing id for tasks/finish');
    const status = String(body.status || 'DONE').toUpperCase();
    oneOf(status, TASK_STATUS, 'status');
    const { rowCount } = await pool.query(
      `UPDATE agent_tasks SET status = $1, updated_at = now() WHERE id = $2 AND project_id = $3`,
      [status, body.id, project]
    );
    if (!rowCount) throw new HttpError(404, `Task "${body.id}" not found in project "${project}"`);
    return { status: 'ok', id: body.id, task_status: status };
  },

  async 'GET /tasks'(_req, url) {
    const project = requireProject(url);
    const params = [project];
    let sql = `SELECT * FROM agent_tasks WHERE project_id = $1`;
    const status = url.searchParams.get('status');
    if (status) {
      params.push(status.toUpperCase());
      sql += ` AND status = $${params.length}`;
    }
    const limit = Math.min(Number(url.searchParams.get('limit') || 20) || 20, 500);
    params.push(limit);
    sql += ` ORDER BY updated_at DESC LIMIT $${params.length}`;
    const { rows } = await pool.query(sql, params);
    return rows.map(iso);
  },

  // Free-text search over knowledge and tasks: ?q=<words>[&project=a,b][&limit=n].
  // Without project it spans every project. Rows rank by where the words are (3 per word in
  // summary, id or keywords, 2 in module or feature, 1 in details), then how many, then recency.
  async 'GET /search'(_req, url) {
    const terms = searchTerms(url.searchParams.get('q'));
    if (!terms.length) throw new HttpError(400, 'Missing "q" with at least one word of 2+ characters');
    const projects = (url.searchParams.get('project') || '').split(',').map((p) => p.trim()).filter(Boolean);
    const limit = Math.min(Number(url.searchParams.get('limit') || 15) || 15, 50);
    // ?excerpt=N: the first N rows (and the best semantic one) carry the start of their details.
    const excerpts = Math.min(Number(url.searchParams.get('excerpt') || 0) || 0, 3);
    // ?commits=N: also the N commits that hold the most words (subject 3, files 2, body 1).
    const commitsWanted = storedSearchColumns ? Math.min(Number(url.searchParams.get('commits') || 0) || 0, 10) : 0;
    // Retired rows (merged, superseded) and unconfirmed drafts stay out unless ?phases=all.
    const live = url.searchParams.get('phases') === 'all' ? '' : "AND phase <> 'deprioritized' AND module <> 'drafts'";

    const [knowledge, tasks, commits] = ftsReady
      ? await ftsSearch(url, terms, projects, limit, live, commitsWanted)
      : await likeSearch(terms, projects, limit, live, commitsWanted);

    // Meaning is measured against ?meaning= (the whole request, when the caller has it: a
    // sentence says more than its loose words) or else the words themselves.
    const meaning = String(url.searchParams.get('meaning') || '').slice(0, 400) || url.searchParams.get('q');

    // Rows close in meaning that the words did not reach (see semantic.mjs); never fatal.
    let semantic = [];
    try {
      semantic = await semanticHits(meaning, {
        projects, exclude: new Set(knowledge.rows.map((r) => `${r.project_id}|${r.id}`)),
      });
    } catch (err) {
      console.error('[semantic] search failed:', err.message);
    }

    // Each word hit carries its similarity in meaning to the question (when the model is up).
    let sims = {};
    try {
      sims = await similarities(meaning, knowledge.rows.map((r) => `${r.project_id}|${r.id}`));
    } catch (err) {
      console.error('[semantic] similarities failed:', err.message);
    }
    // Words find the candidates, meaning orders them: a row far in meaning from the request
    // keeps 60% of its word score, one close to it gets up to 140% (17/10/2026: payroll rows
    // matching "pagamentos" outranked the Sponte payment sync, 0.82 vs 0.88 in meaning).
    const rankOf = (r) => {
      const sim = sims[`${r.project_id}|${r.id}`];
      const base = sim == null ? r.score : r.score * Math.min(1.4, Math.max(0.6, 1 + 8 * (sim - 0.85)));
      // Notes agents keep opening win close calls (27/10/2026): +3.5% at 1 use, +12% at 10, capped at +25%.
      return base * Math.min(1.25, 1 + 0.035 * Math.log2(1 + (Number(r.uses) || 0)));
    };
    knowledge.rows = knowledge.rows
      .map((r) => ({ ...r, rank: Math.round(rankOf(r) * 100) / 100 }))
      .sort((a, b) => b.rank - a.rank || b.hits - a.hits)
      .slice(0, limit);

    if (excerpts && semantic.length) {
      const { rows } = await pool.query('SELECT details FROM system_knowledge WHERE id = $1 AND project_id = $2', [semantic[0].id, semantic[0].project_id]);
      semantic[0] = { ...semantic[0], excerpt: excerpt(rows[0]?.details, 450, terms) };
    }

    // Commits: words find them, meaning orders and labels them (the hook drops the far ones).
    let csims = {};
    try {
      csims = await commitSimilarities(meaning, commits.rows.map((c) => `${c.repo}|${c.sha}`));
    } catch (err) {
      console.error('[semantic] commit similarities failed:', err.message);
    }
    const crank = (c) => {
      const sim = csims[`${c.repo}|${c.sha}`];
      return sim == null ? c.score : c.score * Math.min(1.4, Math.max(0.6, 1 + 8 * (sim - 0.85)));
    };
    commits.rows = commits.rows.map((c) => ({ ...c, similarity: csims[`${c.repo}|${c.sha}`], rank: Math.round(crank(c) * 100) / 100 }))
      .sort((a, b) => b.rank - a.rank).slice(0, commitsWanted);

    // Drafts the request touches (?drafts=N): unconfirmed work that whoever resumes it should
    // turn into a real row. Out of the main search, never more than N.
    let drafts = [];
    const draftsWanted = Math.min(Number(url.searchParams.get('drafts') || 0) || 0, 3);
    if (draftsWanted && ftsReady) {
      try {
        drafts = await draftsFor(url, terms, projects, draftsWanted);
      } catch (err) {
        console.error('[search] drafts failed:', err.message);
      }
    }

    // One hop of the graph from the best three rows, and open notes whose files changed since.
    let related = [];
    let stale = new Map();
    try {
      [related, stale] = await Promise.all([relatedTo(knowledge.rows.slice(0, 3)), staleNotes()]);
      const rsims = await similarities(meaning, related.map((r) => `${r.project_id}|${r.id}`));
      related = related.map((r) => ({ ...r, similarity: rsims[`${r.project_id}|${r.id}`] }));
    } catch (err) {
      console.error('[search] related/stale failed:', err.message);
    }

    return {
      query: terms.join(' '),
      scope: projects.length ? projects : 'all',
      semantic,
      knowledge: knowledge.rows.map(({ details, uses: _uses, ...row }, i) => {
        const inSummary = terms.some((t) => normJs(`${row.summary} ${row.id} ${row.keywords || ''}`).includes(t));
        return iso({
          ...row,
          snippet: inSummary ? undefined : snippet(details, terms) || undefined,
          excerpt: i < excerpts ? excerpt(details, 450, terms) : undefined,
          similarity: sims[`${row.project_id}|${row.id}`],
          stale: stale.get(`${row.project_id}|${row.id}`),
        });
      }),
      ...(related.length ? { related } : {}),
      ...(drafts.length ? { drafts } : {}),
      tasks: tasks.rows.map(iso),
      ...(commitsWanted ? {
        commits: commits.rows.map((c) => ({
          repo: c.repo, sha: c.sha.slice(0, 9), project_id: c.project_id,
          date: (c.committed_at instanceof Date ? c.committed_at.toISOString() : String(c.committed_at)).slice(0, 10),
          subject: c.subject, files: String(c.files || '').split(' ').filter(Boolean).slice(0, 5), hits: c.hits, score: c.score,
          rank: c.rank, similarity: c.similarity,
        })),
      } : {}),
    };
  },

  // Full snapshot for the local read-only cache (`context-cli.mjs pull`).
  async 'GET /export'(_req, url) {
    const project = url.searchParams.get('project') || null;
    const where = project ? 'WHERE project_id = $1' : '';
    const params = project ? [project] : [];
    const knowledge = await pool.query(`SELECT * FROM system_knowledge ${where} ORDER BY id`, params);
    const tasks = await pool.query(`SELECT * FROM agent_tasks ${where} ORDER BY id`, params);
    return {
      exported_at: new Date().toISOString(),
      system_knowledge: knowledge.rows.map(iso),
      agent_tasks: tasks.rows.map(iso),
    };
  },
};

// `/knowledge/<id>` is the only dynamic segment; everything else matches literally.
function match(method, pathname) {
  const direct = routes[`${method} ${pathname}`];
  if (direct) return { handler: direct, params: {} };
  const knowledge = pathname.match(/^\/knowledge\/(.+)$/);
  if (knowledge && method === 'GET') {
    return { handler: routes['GET /knowledge/:id'], params: { id: decodeURIComponent(knowledge[1]) } };
  }
  return null;
}

export async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname.startsWith(BASE_PATH) ? url.pathname.slice(BASE_PATH.length) || '/' : url.pathname;

  if (pathname === '/health') {
    try {
      await pool.query('SELECT 1');
      return send(res, 200, { status: 'ok', database: 'up', semantic: semanticStatus() });
    } catch (err) {
      return send(res, 503, { status: 'degraded', database: 'down', error: err.message });
    }
  }

  if (!authorized(req)) {
    return send(res, 401, { error: 'Unauthorized: send Authorization: Bearer <CONTEXT_API_TOKEN>' });
  }

  const route = match(req.method, pathname);
  if (!route) {
    return send(res, 404, { error: `No route for ${req.method} ${url.pathname}` });
  }

  try {
    const payload = await route.handler(req, url, route.params);
    send(res, 200, payload);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500) console.error('[error]', req.method, url.pathname, err);
    send(res, status, { error: err.message });
  }
}

// Creates or upgrades the schema and probes the optional engines. longLived (the Node server)
// also keeps the AGE graph in sync on a timer and loads the embedding model; a short-lived
// Edge Function does neither (no timers between requests, no room for a 120 MB model).
export async function prepare({ longLived = false } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      await pool.query(DDL);
      break;
    } catch (err) {
      if (attempt >= 10) throw err;
      console.error(`[boot] database not ready (${err.message}); retrying in 3s`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  try {
    for (const ddl of SEARCH_DDL) await pool.query(ddl);
    storedSearchColumns = true;
  } catch (err) {
    console.error(`[boot] stored search columns unavailable (${err.message}); search normalises inline`);
  }
  try {
    await pool.query('CREATE EXTENSION IF NOT EXISTS age');
    await withAge(async (c) => {
      const { rowCount } = await c.query("SELECT 1 FROM ag_catalog.ag_graph WHERE name = 'knowledge'");
      if (!rowCount) await c.query("SELECT ag_catalog.create_graph('knowledge')");
    });
    ageReady = true;
    syncGraph().catch((err) => console.error('[graph] sync failed:', err.message));
    if (longLived) setInterval(() => syncGraph().catch((err) => console.error('[graph] sync failed:', err.message)), 5 * 60_000).unref();
  } catch (err) {
    console.log(`[boot] Apache AGE unavailable (${err.message}); /neighbours uses a recursive query`);
  }
  if (storedSearchColumns) {
    try {
      for (const ddl of FTS_DDL) await pool.query(ddl);
      ftsReady = true;
    } catch (err) {
      console.error(`[boot] full-text columns unavailable (${err.message}); search matches words with LIKE`);
    }
  }
  if (ENABLE_RLS) {
    try {
      for (const table of RLS_TABLES) await pool.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
    } catch (err) {
      console.error(`[boot] row level security not enabled (${err.message})`);
    }
  }
  if (longLived && process.env.SEMANTIC !== 'off') startSemantic(pool);
  return { storedSearchColumns, ftsReady, graph: ageReady ? 'age' : 'sql', rls: ENABLE_RLS };
}

async function boot() {
  const state = await prepare({ longLived: true });
  http.createServer(handle).listen(PORT, () => console.log(`[boot] context-api listening on ${PORT} at ${BASE_PATH} (stored search columns: ${state.storedSearchColumns}, full text: ${state.ftsReady}, graph: ${state.graph})`));
  // The model loads after the server is up: /search answers by keywords meanwhile.
}

// Started directly (`node server.mjs`): serve. Imported (Edge Function, tests): only export.
const isMain = !globalThis.Deno && process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  boot().catch((err) => {
    console.error('[boot] fatal', err);
    process.exit(1);
  });
}
