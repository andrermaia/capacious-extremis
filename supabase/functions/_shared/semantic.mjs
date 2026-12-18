// Semantic layer of /search: a small multilingual embedding model (multilingual-e5-small,
// q8, ~120 MB, CPU) runs inside the API; each knowledge row gets a vector of
// "<Portuguese keywords>. <English summary>", and a question finds rows close in meaning
// even with none of their words. Tested 16/10/2026 on the real base: alone it is noisy
// (unrelated questions score ~0.84, right answers ~0.86), so it only complements the
// keyword search — a row needs SIM_MIN and must stand out from the 10th best by MARGIN.
// Everything here is optional: if the model cannot load, /search works as before.
import process from 'node:process';

const MODEL = process.env.EMBED_MODEL || 'Xenova/multilingual-e5-small';
const SIM_MIN = Number(process.env.SEMANTIC_MIN || 0.855);
const MARGIN = Number(process.env.SEMANTIC_MARGIN || 0.012);
const SCANNER_ROW = /^Discovered module /;

let embedder = null;
// pgvector (the dedicated context-db has it): vectors live and are compared in the database
// (HNSW index) instead of the in-memory maps below. Without it, the maps do the job.
let vdb = null;
let vdbCounts = { rows: 0, commits: 0 };
const vec = (a) => `[${Array.from(a).join(',')}]`;
let status = 'off';
const index = new Map(); // `${project}|${id}` -> { vec: Float32Array, row }
// Commit subjects get vectors too (17/10/2026: commits that only shared loose words, like
// "Claude Code" in an unrelated daemon, reached the prompt). Filled a batch per minute.
const commitIndex = new Map(); // `${repo}|${sha}` -> Float32Array
const COMMIT_HASH_SQL = 'md5(subject)';
const COMMITS_PER_REFRESH = 1024;

export const semanticStatus = () => ({ status, model: MODEL, store: vdb ? 'pgvector' : 'memory', indexed: vdb ? vdbCounts.rows : index.size, commits: vdb ? vdbCounts.commits : commitIndex.size });

async function enableVectors(pool) {
  try {
    await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
    await pool.query('ALTER TABLE system_knowledge ADD COLUMN IF NOT EXISTS embedding_v vector(384) DEFAULT NULL');
    await pool.query('ALTER TABLE git_commits ADD COLUMN IF NOT EXISTS embedding_v vector(384) DEFAULT NULL');
    await pool.query('UPDATE system_knowledge SET embedding_v = embedding::vector(384) WHERE embedding IS NOT NULL AND embedding_v IS NULL');
    await pool.query('UPDATE git_commits SET embedding_v = embedding::vector(384) WHERE embedding IS NOT NULL AND embedding_v IS NULL');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_knowledge_embedding_v ON system_knowledge USING hnsw (embedding_v vector_cosine_ops)');
    await pool.query('CREATE INDEX IF NOT EXISTS idx_commits_embedding_v ON git_commits USING hnsw (embedding_v vector_cosine_ops)');
    vdb = pool;
  } catch (err) {
    console.log(`[semantic] pgvector unavailable (${err.message}); vectors in memory`);
  }
}

const passage = (r) => `passage: ${r.keywords || ''}. ${r.summary}`;
const HASH_SQL = "md5(coalesce(keywords, '') || '. ' || summary)";

async function embed(texts) {
  const out = await embedder(texts, { pooling: 'mean', normalize: true });
  const [n, dim] = out.dims;
  return Array.from({ length: n }, (_, i) => out.data.slice(i * dim, (i + 1) * dim));
}

const metaOf = (r) => ({
  id: r.id, project_id: r.project_id, module: r.module, feature: r.feature, knowledge_type: r.knowledge_type,
  phase: r.phase, tasks_progress: r.tasks_progress, summary: r.summary, keywords: r.keywords,
  updated_at: r.updated_at instanceof Date ? r.updated_at.toISOString() : r.updated_at,
});

export async function startSemantic(pool) {
  try {
    await pool.query('ALTER TABLE system_knowledge ADD COLUMN IF NOT EXISTS embedding real[] DEFAULT NULL');
    await pool.query('ALTER TABLE system_knowledge ADD COLUMN IF NOT EXISTS embedding_hash text DEFAULT NULL');
    await pool.query('ALTER TABLE git_commits ADD COLUMN IF NOT EXISTS embedding real[] DEFAULT NULL');
    await pool.query('ALTER TABLE git_commits ADD COLUMN IF NOT EXISTS embedding_hash text DEFAULT NULL');
    // A variable specifier keeps bundlers (Deno, Supabase) from pulling the package in.
    const pkg = process.env.EMBED_PACKAGE || '@huggingface/transformers';
    const { pipeline, env } = await import(pkg);
    env.cacheDir = process.env.MODEL_DIR || '/app/models';
    env.allowRemoteModels = process.env.MODEL_REMOTE === '1';
    status = 'loading';
    embedder = await pipeline('feature-extraction', MODEL, { dtype: 'q8' });
    await enableVectors(pool);
    const { rows } = vdb ? { rows: [] } : await pool.query(
      `SELECT id, project_id, module, feature, knowledge_type, phase, tasks_progress, summary, keywords, updated_at, embedding
         FROM system_knowledge WHERE embedding IS NOT NULL AND embedding_hash = ${HASH_SQL}`
    );
    for (const r of rows) index.set(`${r.project_id}|${r.id}`, { vec: Float32Array.from(r.embedding), row: metaOf(r) });
    const commits = vdb ? { rows: [] } : await pool.query(`SELECT repo, sha, embedding FROM git_commits WHERE embedding IS NOT NULL AND embedding_hash = ${COMMIT_HASH_SQL}`);
    for (const c of commits.rows) commitIndex.set(`${c.repo}|${c.sha}`, Float32Array.from(c.embedding));
    status = 'ready';
    console.log(`[semantic] ${MODEL} ready, ${vdb ? 'vectors in pgvector' : `${index.size} rows and ${commitIndex.size} commits indexed`}`);
    refresh(pool);
    setInterval(() => refresh(pool), 60_000).unref();
  } catch (err) {
    status = 'off';
    embedder = null;
    console.error(`[semantic] disabled: ${err.message}`);
  }
}

// Embeds rows that are new or whose summary/keywords changed (hash differs), 64 at a time,
// without touching updated_at. Retired rows leave the in-memory index.
let refreshing = false;
async function refresh(pool) {
  if (!embedder || refreshing) return;
  refreshing = true;
  try {
    const gone = await pool.query("SELECT id, project_id FROM system_knowledge WHERE phase = 'deprioritized'");
    for (const r of gone.rows) index.delete(`${r.project_id}|${r.id}`);
    for (;;) {
      const { rows } = await pool.query(
        `SELECT id, project_id, module, feature, knowledge_type, phase, tasks_progress, summary, keywords, updated_at
           FROM system_knowledge
          WHERE phase <> 'deprioritized' AND module <> 'drafts' AND summary NOT LIKE 'Discovered module %'
            AND embedding_hash IS DISTINCT FROM ${HASH_SQL}
          LIMIT 64`
      );
      if (!rows.length) break;
      const vecs = await embed(rows.map(passage));
      // (commits below, after the rows)
      for (const [i, r] of rows.entries()) {
        await pool.query(
          `UPDATE system_knowledge SET embedding = $1, embedding_hash = ${HASH_SQL}${vdb ? ', embedding_v = $1::real[]::vector(384)' : ''} WHERE id = $2 AND project_id = $3`,
          [Array.from(vecs[i]), r.id, r.project_id]
        );
        if (!vdb) index.set(`${r.project_id}|${r.id}`, { vec: vecs[i], row: metaOf(r) });
      }
    }
    for (let done = 0; done < COMMITS_PER_REFRESH;) {
      const { rows } = await pool.query(
        `SELECT repo, sha, subject FROM git_commits WHERE embedding_hash IS DISTINCT FROM ${COMMIT_HASH_SQL} ORDER BY committed_at DESC LIMIT 64`
      );
      if (!rows.length) break;
      const vecs = await embed(rows.map((c) => `passage: ${c.subject}`));
      for (const [i, c] of rows.entries()) {
        await pool.query(`UPDATE git_commits SET embedding = $1, embedding_hash = ${COMMIT_HASH_SQL}${vdb ? ', embedding_v = $1::real[]::vector(384)' : ''} WHERE repo = $2 AND sha = $3`, [Array.from(vecs[i]), c.repo, c.sha]);
        if (!vdb) commitIndex.set(`${c.repo}|${c.sha}`, vecs[i]);
      }
      done += rows.length;
    }
    // With pgvector the in-memory index stays empty: the status counts the stored vectors instead.
    if (vdb) {
      const { rows: [c] } = await pool.query(`SELECT (SELECT count(*) FROM system_knowledge WHERE embedding_v IS NOT NULL AND phase <> 'deprioritized')::int AS rows,
        (SELECT count(*) FROM git_commits WHERE embedding_v IS NOT NULL)::int AS commits`);
      vdbCounts = c;
    }
  } catch (err) {
    console.error(`[semantic] refresh failed: ${err.message}`);
  } finally {
    refreshing = false;
  }
}

// The question's vector, kept for the few calls of one search (hits and similarities).
const recent = new Map();
async function queryVector(question) {
  if (recent.has(question)) return recent.get(question);
  const [q] = await embed([`query: ${question}`]);
  recent.set(question, q);
  if (recent.size > 20) recent.delete(recent.keys().next().value);
  return q;
}

// How close in meaning each given row is to the question ({ 'project|id': similarity }), so
// the caller can drop word hits that only share loose words (measured 16/10/2026 on real
// prompts: unrelated word hits 0.78-0.82, the right rows 0.82-0.90). Rows without a vector
// are left out.
export async function similarities(question, keys) {
  if (!embedder || !question || !keys.length) return {};
  const q = await queryVector(question);
  if (vdb) {
    const { rows } = await vdb.query(
      `SELECT project_id || '|' || id AS k, 1 - (embedding_v <=> $1::vector) AS sim FROM system_knowledge
        WHERE embedding_v IS NOT NULL AND project_id || '|' || id = ANY($2)`, [vec(q), keys]);
    return Object.fromEntries(rows.map((r) => [r.k, Math.round(r.sim * 1000) / 1000]));
  }
  if (!index.size) return {};
  const out = {};
  for (const key of keys) {
    const vec = index.get(key)?.vec;
    if (!vec) continue;
    let s = 0;
    for (let d = 0; d < vec.length; d++) s += vec[d] * q[d];
    out[key] = Math.round(s * 1000) / 1000;
  }
  return out;
}

// The same for commits ({ 'repo|sha': similarity }); commits not embedded yet are left out.
export async function commitSimilarities(question, keys) {
  if (!embedder || !question || !keys.length) return {};
  const q = await queryVector(question);
  if (vdb) {
    const { rows } = await vdb.query(
      `SELECT repo || '|' || sha AS k, 1 - (embedding_v <=> $1::vector) AS sim FROM git_commits
        WHERE embedding_v IS NOT NULL AND repo || '|' || sha = ANY($2)`, [vec(q), keys]);
    return Object.fromEntries(rows.map((r) => [r.k, Math.round(r.sim * 1000) / 1000]));
  }
  if (!commitIndex.size) return {};
  const out = {};
  for (const key of keys) {
    const vec = commitIndex.get(key);
    if (!vec) continue;
    let s = 0;
    for (let d = 0; d < vec.length; d++) s += vec[d] * q[d];
    out[key] = Math.round(s * 1000) / 1000;
  }
  return out;
}

// Rows close in meaning to the question that the keyword search did not return.
export async function semanticHits(question, { projects = [], exclude = new Set(), limit = 3 } = {}) {
  if (!embedder || !question || (!vdb && !index.size)) return [];
  const q = await queryVector(question);
  if (vdb) {
    // The ten nearest by the HNSW index; the same bar and margin over the tenth as in memory.
    const params = [vec(q)];
    const scope = projects.length ? `AND project_id = ANY($${params.push(projects)})` : '';
    const { rows } = await vdb.query(
      `SELECT id, project_id, module, feature, knowledge_type, phase, tasks_progress, summary, keywords, updated_at,
              1 - (embedding_v <=> $1::vector) AS sim
         FROM system_knowledge
        WHERE embedding_v IS NOT NULL AND phase <> 'deprioritized' AND module <> 'drafts' AND summary NOT LIKE 'Discovered module %' ${scope}
        ORDER BY embedding_v <=> $1::vector LIMIT 10`, params);
    const tenth = rows[9]?.sim ?? 0;
    return rows
      .filter((r) => r.sim >= SIM_MIN && r.sim - tenth >= MARGIN && !exclude.has(`${r.project_id}|${r.id}`))
      .slice(0, limit)
      .map(({ sim, ...r }) => ({ ...metaOf(r), similarity: Math.round(sim * 1000) / 1000 }));
  }
  const scored = [];
  for (const { vec, row } of index.values()) {
    if (projects.length && !projects.includes(row.project_id)) continue;
    if (row.phase === 'deprioritized' || row.module === 'drafts' || SCANNER_ROW.test(row.summary)) continue;
    let s = 0;
    for (let d = 0; d < vec.length; d++) s += vec[d] * q[d];
    scored.push([s, row]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  const tenth = scored[9]?.[0] ?? 0;
  return scored
    .filter(([s, row]) => s >= SIM_MIN && s - tenth >= MARGIN && !exclude.has(`${row.project_id}|${row.id}`))
    .slice(0, limit)
    .map(([s, row]) => ({ ...row, similarity: Math.round(s * 1000) / 1000 }));
}
