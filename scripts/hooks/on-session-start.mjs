#!/usr/bin/env node
// SessionStart hook (startup, resume, clear, compact): hands a new or compacted
// session its project context once, instead of on every prompt — module list,
// work in progress in other sessions, blocked tasks, the latest results and the
// knowledge items still in progress. It also refreshes the universal rules files
// in the background (sync-rules, at most every 10 minutes).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import {
  readStdinJson, emit, projectRoot, detectProject, loadState, saveState, runCliAsync, callApi, withLocalFallback,
  saveModulesCache, stateFile, scriptPath, cliEnv, apiUrl, protocolText, apiRequest, savePathsIndex, CLI, packUnits, SESSION_BUDGET,
} from './hook-lib.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_MS = 2 * DAY_MS;
const BLOCKED_MS = 14 * DAY_MS;
const ITEM_MS = 14 * DAY_MS;

const input = readStdinJson();
if (input.agent_id) process.exit(0);

const root = projectRoot(input);
if (!root) process.exit(0); // outside every project: only the universal rules apply
if (!apiUrl()) {
  // The address is configuration, not code (the repository is public): say once how to set it.
  emit({
    systemMessage: '⚠️ Base de conhecimento desligada: CONTEXT_API_URL não configurada nesta máquina (sem servidor? um projeto gratuito do Supabase serve: veja SUPABASE.md da skill)',
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `[managing-system-context] CONTEXT_API_URL não está configurada (ambiente ou bloco "env" de <raiz>/.claude/settings.local.json): a base compartilhada está desligada nesta sessão e os hooks não fazem nada. Avise o usuário; não use --no-api. Se ele ainda não tem servidor, sugira um projeto do Supabase (plano gratuito, região mais próxima) e, com o ref do projeto e o Supabase CLI logado (npx supabase login), rode: node "${scriptPath('setup-supabase.mjs')}" --project-ref <ref>. O script publica a API como Edge Function, grava URL e token nas configurações sem mostrar o token e confere a saúde; detalhes em SUPABASE.md.` },
  });
  process.exit(0);
}
const { project, folder } = detectProject(input, root);
const url = apiUrl();
const state = loadState(input.session_id);
const read = (args) => callApi(root, [...args, '--project', project, '--api-url', url], { timeoutMs: 8000 });

// Background jobs, detached and throttled across sessions by stamp files.
// The clone follows origin/main by itself (fast-forward only): every agent's hooks run these files.
inBackground('self-update', 60 * 60 * 1000, [scriptPath('self-update.mjs'), '--quiet']);
inBackground('sync-rules', 10 * 60 * 1000, [scriptPath('sync-rules.mjs'), '--quiet']);
inBackground('hygiene', 7 * DAY_MS, [scriptPath('hygiene.mjs'), '--fix', '--save', '--quiet']);
// The local cache is what reads fall back to when the API is unreachable: keep it a week fresh at most.
inBackground('pull', 7 * DAY_MS, [scriptPath('context-cli.mjs'), 'pull']);
// Commits of the repositories under the root, so a search finds what changed and when.
inBackground('commits', 6 * 60 * 60 * 1000, [scriptPath('ingest-commits.mjs'), '--root', root, '--quiet']);
// Finished sessions become drafts by a small model through the Batches API (off without its key).
inBackground('consolidate', 2 * 60 * 60 * 1000, [scriptPath('consolidate.mjs'), '--quiet']);
// Duplicate notes become merge drafts the same way; daily so a batch is collected the day after,
// and cheap because a pair is proposed only once.
inBackground('merge-duplicates', DAY_MS, [scriptPath('merge-duplicates.mjs'), '--quiet']);
// Drafts with proposals become notes by fixed rules; thin Stop drafts retire after 3 days.
const AUTO = process.env.CONTEXT_AUTO_CONFIRM !== '0';
if (AUTO) inBackground('auto-confirm', DAY_MS, [scriptPath('auto-confirm.mjs'), '--quiet']);

// At the root the digest spans every project; inside a product, that product and the cross-project rows.
const digestScope = project === path.basename(root).toLowerCase() ? '' : `project=${encodeURIComponent(`${project},projetos`)}&`;
const [modulesRaw, open, blocked, done, inProgress, hygiene, pathsIndex, digest] = await Promise.all([
  read(['list-modules']),
  read(['list-tasks', '--status', 'IN_PROGRESS', '--limit', '30']),
  read(['list-tasks', '--status', 'BLOCKED', '--limit', '10']),
  read(['list-tasks', '--status', 'DONE', '--limit', '30']),
  read(['query', '--phase', 'in_progress']),
  callApi(root, ['get', 'HYGIENE-REPORT', '--project', 'global', '--api-url', url], { timeoutMs: 8000 }),
  apiRequest(root, 'GET', 'paths', null, { timeoutMs: 8000 }),
  apiRequest(root, 'GET', `digest?${digestScope}days=7&limit=8`, null, { timeoutMs: 8000 }),
]);
// The edit hook's file radar reads this index locally (no network at edit time).
if (pathsIndex.ok && Array.isArray(pathsIndex.data)) savePathsIndex(pathsIndex.data);
const listing = withLocalFallback(root, ['list-modules', '--project', project], modulesRaw);
const modules = listing.ok && Array.isArray(listing.data) ? listing.data : [];
if (listing.source === 'api' && modules.length) saveModulesCache(project, modules);

const rows = (r) => (r.ok && Array.isArray(r.data) ? r.data : []);
const now = Date.now();
// Clock times, not "há 9 h": the block then reads the same in every session until the base
// changes, and the prompt cache reuses it (measured 17/10/2026: rewritten in each session, it
// was about a third of the skill's extra cost on recall questions).
const WHEN = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const age = (iso) => WHEN.format(new Date(iso)).replace(',', '');
const cut = (s, n) => {
  const text = String(s || '').replace(/\s+/g, ' ').trim();
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
};
const mine = new Set((state.tasks || []).map((t) => t.id));
const fresh = (t, ms) => now - Date.parse(t.updated_at) < ms && !mine.has(t.id);
const realStep = (t) => t.current_step && t.current_step !== 'Task started';
const taskLine = (t) => `- ${t.id} · ${t.module} · ${age(t.updated_at)} · ${cut(t.task_description, 70)}${realStep(t) ? ` — ${cut(t.current_step, 70)}` : ''}`;

const openNow = rows(open).filter((t) => fresh(t, RECENT_MS)).slice(0, 4);
const stuck = rows(blocked).filter((t) => fresh(t, BLOCKED_MS)).slice(0, 3);
const results = rows(done).filter((t) => /^resultado:/i.test(t.current_step || '')).slice(0, 3);
const pending = rows(inProgress).filter((k) => now - Date.parse(k.updated_at) < ITEM_MS).slice(0, 4);

state.project = project;
state.sessionContext = { at: new Date().toISOString(), source: input.source || 'startup' };
// A new, cleared or compacted context holds none of the notes shown before: the prompt hook may show them again.
state.shown = {};
saveState(input.session_id, state);

const moduleLine = modules.length
  ? modules.map((m) => m.module).join(', ')
  : '(nenhum módulo cadastrado — rode bootstrap-scan ou init)';
// What changed in the base this week replaces the module list (list-modules still has it): a
// handful of decisions and debts, and the drafts the Stop hook left for confirmation.
const hasDigest = digest.ok && digest.data?.counts;
const counts = hasDigest ? Object.entries(digest.data.counts).map(([p, n]) => `${p} ${n}`).join(', ') : '';
// The sections in the order they are shown; `rank` is the order they get the budget in (what
// other sessions are doing and how recent work ended matter most; drafts and hygiene least).
const groups = [
  { rank: 2, title: `Novidades da base (${digest.data?.days} dias · ${counts}):`, items: hasDigest ? (digest.data.changed || []).map((k) => `- ${k.project_id}/${k.id} · ${cut(k.summary, 120)}`) : [] },
  { rank: 5, title: AUTO ? `Rascunhos abertos (${digest.data?.drafts_total}; os com notas propostas viram nota sozinhos):` : `Rascunhos a confirmar (${digest.data?.drafts_total}; trabalho que terminou sem upsert):`,
    items: hasDigest ? (digest.data.drafts || []).map((k) => `- ${k.project_id}/${k.id} · ${cut(k.summary, 110)}`) : [],
    footer: AUTO
      ? 'Ninguém precisa confirmá-los: auto-confirm grava as notas propostas que passam nas regras fixas e aposenta o resto; rascunho sem propostas sai em 3 dias, handoff fica para quem retomar. '
        + 'Ao retomar um deles, grave a linha real com "supersedes":"<ID do rascunho>". CONTEXT_AUTO_CONFIRM=0 volta à confirmação manual.'
      : 'Ao retomar um deles, grave a linha real com "supersedes":"<ID do rascunho>" (o rascunho sai e os arquivos passam para ela). '
        + `Rascunho (Haiku) com notas propostas: ${CLI} confirm-draft <ID> --project <p> grava todas numa chamada (--ids A,B · --skip 2 · --discard descarta).` },
  { rank: 5, title: 'Notas gravadas automaticamente de rascunhos (24 h):', items: autoApplied().map((e) => `- ${e.project}/${e.id} · ${cut(e.summary, 110)}`) },
  { rank: 0, title: 'Em andamento em outras sessões (48 h):', items: openNow.map(taskLine) },
  { rank: 4, title: 'Bloqueadas (14 dias):', items: stuck.map(taskLine) },
  { rank: 1, title: 'Resultados recentes:', items: results.map((t) => `- ${age(t.updated_at)} · ${cut(t.task_description, 60)} → ${cut(String(t.current_step).replace(/^resultado:\s*/i, ''), 110)}`) },
  { rank: 3, title: 'Itens em andamento na base (14 dias):', items: pending.map((k) => `- ${k.id}${k.tasks_progress ? ` (${k.tasks_progress})` : ''} · ${cut(k.summary, 110)}`) },
  // The weekly hygiene report, while it still has findings.
  { rank: 6, title: 'Faxina da base:', items: hygiene.ok && hygiene.data?.knowledge_type === 'technical_debt' ? [`- ${cut(hygiene.data.summary, 220)} (detalhes: ${CLI} get HYGIENE-REPORT --project global)`] : [] },
];
// Items go in whole, section by section in rank order, while they fit the budget; a section's
// title (and footer) is paid by its first item.
const units = [...groups].sort((a, b) => a.rank - b.rank).flatMap((g) => g.items.map((line, i) => ({ g, line,
  lines: i === 0 ? [g.title, line, ...(g.footer ? [g.footer] : [])] : [line] })));
const { kept } = packUnits(units, SESSION_BUDGET);
const shownBlock = groups.flatMap((g) => {
  const lines = kept.filter((u) => u.g === g).map((u) => u.line);
  if (!lines.length) return [];
  const more = g.items.length - lines.length;
  return ['', g.title, ...lines, ...(more > 0 ? [`- +${more} fora do limite de contexto`] : []), ...(g.footer ? [g.footer] : [])];
});
const context = [
  `[managing-system-context] Início de sessão · projeto ${project} (pasta ${folder}) · fonte ${listing.source === 'api' ? 'API' : 'cache local (somente leitura)'}${listing.apiError ? ` — API indisponível: ${cut(listing.apiError, 100)}` : ''}.`,
  ...(hasDigest ? [] : [`Módulos: ${moduleLine}`]),
  ...shownBlock,
  '',
  protocolText(project),
].join('\n');

emit({
  systemMessage: `🗂️ Contexto da sessão · projeto ${project} · ${openNow.length} em andamento · ${results.length} resultado(s) recente(s)`,
  hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
});

// Runs a script detached, at most once per `everyMs` across all sessions (stamp file);
// the session never waits for it. CONTEXT_SYNC_RULES=0 turns every background job off (tests).
// What auto-confirm.mjs saved in the last day (its audit file; read here so the hook loads no more code).
function autoApplied() {
  const file = path.join(process.env.CONTEXT_CONSOLIDATE_DIR || path.join(os.homedir(), '.claude', 'context-consolidate'), 'auto-applied.jsonl');
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e) => e && e.action === 'applied' && Date.now() - new Date(e.at).getTime() < DAY_MS).slice(-8);
}

function inBackground(name, everyMs, args) {
  if (process.env.CONTEXT_SYNC_RULES === '0') return;
  const stamp = path.join(path.dirname(stateFile(name)), `${name}.stamp`);
  try {
    if (Date.now() - fs.statSync(stamp).mtimeMs < everyMs) return;
  } catch {}
  try {
    fs.writeFileSync(stamp, new Date().toISOString());
    spawn(process.execPath, args, { cwd: root, detached: true, stdio: 'ignore', windowsHide: true, env: cliEnv(root) }).unref();
  } catch {}
}
