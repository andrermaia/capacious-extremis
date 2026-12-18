import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { searchWords, cleanPrompt, packUnits, SESSION_BUDGET, projectRoot, installedRoot } from '../scripts/hooks/hook-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillDir = path.resolve(__dirname, '..');
const hook = (name) => path.join(skillDir, 'scripts', 'hooks', name);

// A fake shared API: records every call, keeps tasks, answers like the Takius context API.
function fakeApi() {
  const calls = [];
  const tasks = [];
  let down = false;
  let hygieneReport = null;
  let pathsRows = [];
  let digestReply = null;
  let playbook = null;
  let n = 0;
  const task = (id) => tasks.find((t) => t.id === id) || {};
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const route = url.pathname.replace(/^\/v1\/context\//, '');
      const json = body ? JSON.parse(body) : {};
      const project = url.searchParams.get('project');
      calls.push({ route, method: req.method, project, query: Object.fromEntries(url.searchParams), body: json });
      if (down) { res.writeHead(503); res.end('{"error":"down"}'); return; }
      const now = () => new Date().toISOString();
      const reply = {
        modules: () => [{ module: 'louza', total_count: 3 }, { module: 'agent-context', total_count: 2 }],
        'tasks/start': () => {
          const t = { id: `TASK-FAKE${++n}-${n}`, project_id: project, module: json.module, task_description: json.desc, status: 'IN_PROGRESS', current_step: 'Task started', updated_at: now() };
          tasks.push(t);
          return { status: 'IN_PROGRESS', id: t.id, module: t.module };
        },
        'tasks/step': () => { Object.assign(task(json.id), { current_step: json.step, updated_at: now() }); return { status: 'ok' }; },
        'tasks/finish': () => { Object.assign(task(json.id), { status: json.status, updated_at: now() }); return { status: 'ok', id: json.id, task_status: json.status }; },
        tasks: () => tasks.filter((t) => t.project_id === project && (!url.searchParams.get('status') || t.status === url.searchParams.get('status')))
          .sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
        query: () => (url.searchParams.get('phase') === 'in_progress'
          ? [{ id: 'LOUZA-WIP-1', module: 'louza', phase: 'in_progress', tasks_progress: '02/05', summary: 'Rematricula 2027 half done', updated_at: now() },
            { id: 'OLD-WIP', module: 'louza', phase: 'in_progress', summary: 'Untouched for a month', updated_at: '2026-01-01T00:00:00Z' }] : []),
        upsert: () => ({ status: 'ok', id: json.id, action: 'inserted' }),
        paths: () => (req.method === 'GET' ? pathsRows : { status: 'ok', updated: (json.items || []).length, missing: [] }),
        digest: digestReply ? () => digestReply : undefined,
        search: () => {
          const words = String(url.searchParams.get('q') || '').toLowerCase().split(/\s+/).filter(Boolean);
          const rows = [
            { id: 'LOUZA-BOLETIM-1', project_id: 'louza', module: 'louza', summary: 'Boletim do louza: trimestre fecha pela media ponderada' },
            { id: 'RULE-BOLETIM', project_id: 'global', module: 'rules', summary: 'Boletim louza rule that must not show' },
            { id: 'WEAK-1', project_id: 'louza', module: 'louza', summary: 'Unrelated note', details: 'corrija boletim louza' },
            { id: 'LOOSE-1', project_id: 'louza', module: 'louza', summary: 'Louza boletim words, nothing to do with the prompt', similarity: 0.79 },
            { id: 'NEAR-1', project_id: 'louza', module: 'louza', summary: 'Boletim louza near but not about it', similarity: 0.83 },
          ];
          const knowledge = rows.map((r) => {
            const strong = words.filter((w) => r.summary.toLowerCase().includes(w)).length;
            const weak = words.filter((w) => !r.summary.toLowerCase().includes(w) && String(r.details || '').includes(w)).length;
            return { ...r, hits: strong + weak, score: 3 * strong + weak, excerpt: url.searchParams.get('excerpt') ? `Detalhes de ${r.module}: a média pondera 4, 3 e 3.` : undefined };
          }).filter((r) => r.hits);
          const semantic = [{ id: 'SEM-1', project_id: 'louza', module: 'louza', summary: 'Report card grades close by weighted mean', similarity: 0.87 },
            { id: 'SEM-NOISE', project_id: 'louza', module: 'louza', summary: 'Barely related note', similarity: 0.858 },
            { id: 'LOUZA-BOLETIM-1', project_id: 'louza', module: 'louza', summary: 'duplicate of a word hit', similarity: 0.9 }];
          const commits = url.searchParams.get('commits') ? [
            { repo: 'louza', sha: 'abc123456', project_id: 'louza', date: '2026-10-01', subject: 'fix(boletim): media ponderada do louza', score: 6, hits: 2 },
            { repo: 'louza', sha: 'def999999', project_id: 'louza', date: '2026-09-01', subject: 'chore: louza deps', score: 3, hits: 1 },
            { repo: 'maestro', sha: 'fff111111', project_id: 'projetos', date: '2026-10-15', subject: 'feat(daemon): boletim louza words, other meaning', score: 6, hits: 2, similarity: 0.79 },
          ] : undefined;
          const related = [{ for: 'louza|LOUZA-BOLETIM-1', dir: 'out', kind: 'contradicts', project_id: 'louza', id: 'LOUZA-BOLETIM-OLD', summary: 'Old rule: simple mean' }];
          for (const k of knowledge) if (k.id === 'LOUZA-BOLETIM-1') k.stale = { repo: 'louza', sha: 'abc1234', date: '2026-10-10', subject: 'fix(boletim)' };
          const drafts = url.searchParams.get('drafts') ? [{ project_id: 'louza', id: 'DRAFT-T-1', summary: 'Rascunho: ajustar o boletim do louza → feito em parte' }] : undefined;
          return { query: words.join(' '), scope: 'all', knowledge, tasks: [], semantic, commits, related, drafts };
        },
      }[route] || (route === 'knowledge/HYGIENE-REPORT' && hygieneReport ? () => hygieneReport : null)
        || (route.startsWith('knowledge/PLAYBOOK-') && playbook ? () => playbook : null);
      res.writeHead(reply ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply ? reply() : { error: 'not found' }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}/v1/context`,
    calls,
    tasks,
    routes: (r) => calls.filter((c) => c.route === r),
    setDown: (v) => { down = v; },
    setHygiene: (r) => { hygieneReport = r; },
    setPaths: (rows) => { pathsRows = rows; },
    setDigest: (r) => { digestReply = r; },
    setPlaybook: (r) => { playbook = r; },
    close: () => server.close(),
  })));
}

// A project root that holds the skill where the hooks expect it, plus a private tmpdir for state.
function workspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-hooks-'));
  const root = path.join(base, 'projetos');
  fs.mkdirSync(path.join(root, '.agents', 'skills'), { recursive: true });
  fs.symlinkSync(skillDir, path.join(root, '.agents', 'skills', 'managing-system-context'), 'junction');
  const tmp = path.join(base, 'tmp');
  fs.mkdirSync(tmp);
  return { base, root, tmp, stateFile: (sid) => path.join(tmp, 'claude-context-hooks', `${sid}.json`) };
}

function runHook(ws, api, name, payload, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env, CONTEXT_API_URL: api.url, CONTEXT_API_TOKEN: 'test', CLAUDE_PROJECT_DIR: ws.root,
      TEMP: ws.tmp, TMP: ws.tmp, TMPDIR: ws.tmp, HOME: ws.base, USERPROFILE: ws.base, CONTEXT_SYNC_RULES: '0', NODE_NO_WARNINGS: '1', ...extraEnv,
    };
    const child = spawn(process.execPath, [hook(name)], { env, cwd: ws.root });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (status) => {
      if (status !== 0) return reject(new Error(`${name} exit ${status}: ${err}`));
      resolve(out.trim() ? JSON.parse(out) : null);
    });
    child.stdin.end(JSON.stringify({ cwd: ws.root, transcript_path: '', ...payload }));
  });
}

let api;
let ws;
test.beforeEach(async () => { api = await fakeApi(); ws = workspace(); });
test.afterEach(() => { api.close(); fs.rmSync(ws.base, { recursive: true, force: true }); });

const prompt = (sid, text) => runHook(ws, api, 'on-prompt.mjs', { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: text, prompt_id: 'p1' });
const edit = (sid, extra = {}) => runHook(ws, api, 'on-edit-guard.mjs', { session_id: sid, hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(ws.root, 'louza', 'x.ts'), content: 'x' }, ...extra });
const stop = (sid) => runHook(ws, api, 'on-stop.mjs', { session_id: sid, hook_event_name: 'Stop', stop_hook_active: false });
// A transcript of one turn: the prompt, then Bash calls with their outputs.
function transcript(name, calls, before = []) {
  const lines = [...before, { type: 'user', message: { role: 'user', content: 'pedido' } }];
  calls.forEach(([command, output], i) => {
    lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command } }] } });
    lines.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: output }] } });
  });
  lines.push({ type: 'assistant', message: { content: [{ type: 'text', text: 'Feito.' }] } });
  const file = path.join(ws.base, `${name}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}
const stopWith = (sid, file) => runHook(ws, api, 'on-stop.mjs', { session_id: sid, hook_event_name: 'Stop', transcript_path: file });
const state = (sid) => JSON.parse(fs.readFileSync(ws.stateFile(sid), 'utf8'));

test('on-prompt opens the task itself, with the module the prompt mentions', async () => {
  const out = await prompt('s1', 'Corrija o boletim do louza <ide_selection>código</ide_selection>');
  const [start] = api.routes('tasks/start');
  assert.equal(start.project, 'projetos');
  assert.equal(start.body.module, 'louza');
  assert.equal(start.body.desc, 'Corrija o boletim do louza');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /Tarefa TASK-FAKE1-1 \(módulo louza\) aberta pelo hook/);
  // No session start in this session: the prompt carries the whole protocol, without narration.
  assert.match(ctx, /não rode task-start nem task-finish/);
  assert.match(ctx, /"type":"architecture_decision\|system_model/);
  assert.match(ctx, /upsert --project projetos --file -/);
  assert.match(ctx, /Subagentes ficam fora do protocolo/);
  assert.doesNotMatch(ctx, /anuncie/i);
  // The hook searched the base with the prompt's words and shows the hit, never a rule.
  assert.equal(api.routes('search')[0].query.q, 'corrija boletim louza');
  assert.match(ctx, /Da base[\s\S]*- louza\/LOUZA-BOLETIM-1 · Boletim do louza/);
  assert.doesNotMatch(ctx, /RULE-BOLETIM/);
  // Three words found only in the details score 3 < 5: not shown.
  assert.doesNotMatch(ctx, /WEAK-1/);
  // A row close in meaning comes after the word hits, marked; a duplicate of a word hit does not.
  assert.match(ctx, /- ≈ louza\/SEM-1 · Report card grades/);
  assert.equal((ctx.match(/LOUZA-BOLETIM-1/g) || []).length, 1);
  assert.match(out.systemMessage, /🟢 Etapa 2\/3 · Tarefa · TASK-FAKE1-1/);
  assert.deepEqual(state('s1').tasks.map((t) => [t.id, t.finished]), [['TASK-FAKE1-1', false]]);
});

test('a prompt that arrives with the task still open continues it instead of opening another', async () => {
  await prompt('s2', 'primeiro pedido');
  const out = await prompt('s2', 'segundo pedido');
  assert.equal(api.routes('tasks/start').length, 1);
  assert.equal(api.routes('tasks/step')[0].body.step, 'novo pedido: segundo pedido');
  assert.match(out.systemMessage, /TASK-FAKE1-1 \(continuação\)/);
});

test('a task left open by an old turn is closed as BLOCKED and a new one opens', async () => {
  fs.mkdirSync(path.dirname(ws.stateFile('s3')), { recursive: true });
  fs.writeFileSync(ws.stateFile('s3'), JSON.stringify({ project: 'projetos', tasks: [{ id: 'TASK-OLD-1', project: 'projetos', finished: false, startedAt: '2026-01-01T00:00:00Z' }] }));
  await prompt('s3', 'pedido novo');
  assert.deepEqual(api.routes('tasks/finish').map((c) => [c.body.id, c.body.status]), [['TASK-OLD-1', 'BLOCKED']]);
  assert.equal(api.routes('tasks/start').length, 1);
});

test('the first edit of a turn carries the upsert reminder, the next ones pass silently', async () => {
  await prompt('s4', 'pedido');
  const first = await edit('s4');
  assert.match(first.hookSpecificOutput.additionalContext, /grave numa chamada só \(upsert --file -\)/);
  assert.equal(first.hookSpecificOutput.permissionDecision, undefined);
  assert.equal(await edit('s4'), null);
});

test('subagents pass the edit guard without a task and without touching the API', async () => {
  assert.equal(await edit('s5', { agent_id: 'a123', agent_type: 'general-purpose' }), null);
  assert.equal(api.calls.length, 0);
});

test('on-stop closes the task by itself and never blocks the turn', async () => {
  await prompt('s6', 'pedido');
  const out = await stop('s6');
  assert.equal(out.decision, undefined);
  assert.deepEqual(api.routes('tasks/finish').map((c) => [c.body.id, c.body.status]), [['TASK-FAKE1-1', 'DONE']]);
  assert.match(out.systemMessage, /TASK-FAKE1-1 fechada\(s\) · nada gravado na base/);
  assert.equal(state('s6').tasks[0].finished, true);
});

test('on-stop counts the turn\'s upserts from the transcript; a summary naming task-finish closes nothing', async () => {
  await prompt('s7', 'pedido');
  const file = transcript('s7', [
    ['node context-cli.mjs upsert --project projetos --file - <<EOF\n[{"id":"A","summary":"move task-finish --id TASK-FAKE1-1 to on-stop"},{"id":"B"}]\nEOF',
      '{"status":"ok","count":2,"results":[{"id":"A","action":"inserted"},{"id":"B","action":"updated"}]}'],
  ], [
    // An upsert from the previous turn does not count in this one.
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'old', name: 'Bash', input: { command: 'node context-cli.mjs upsert --id OLD' } }] } },
  ]);
  const out = await stopWith('s7', file);
  assert.match(out.systemMessage, /TASK-FAKE1-1 fechada\(s\) · 2 conhecimento\(s\) gravado\(s\)/);
  assert.deepEqual(api.routes('tasks/finish').map((c) => [c.body.id, c.body.status]), [['TASK-FAKE1-1', 'DONE']]);
});

test('a task the agent closed by hand as BLOCKED keeps that status', async () => {
  await prompt('s8', 'pedido');
  const file = transcript('s8', [['node context-cli.mjs task-finish --project projetos --id TASK-FAKE1-1 --status BLOCKED', '{"status":"ok"}']]);
  await stopWith('s8', file);
  assert.equal(api.routes('tasks/finish').length, 0);
  assert.equal(state('s8').tasks[0].finished, true);
});

test('editing after the turn closed opens a new task instead of denying', async () => {
  await prompt('s9', 'pedido do louza');
  await stop('s9');
  const out = await edit('s9');
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined);
  assert.match(out.systemMessage, /TASK-FAKE2-2 aberta automaticamente \(módulo louza\)/);
  assert.equal(api.routes('tasks/start')[1].body.desc, 'continuação: pedido do louza');
});

test('with the API down the prompt says so and edits are denied', async () => {
  api.setDown(true);
  const out = await prompt('s10', 'pedido');
  assert.match(out.hookSpecificOutput.additionalContext, /A tarefa NÃO foi aberta/);
  const denied = await edit('s10');
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /fora do ar/);
  assert.equal(await stop('s10'), null);
});

const sessionStart = (sid, source = 'startup') => runHook(ws, api, 'on-session-start.mjs', { session_id: sid, hook_event_name: 'SessionStart', source });

test('session start brings modules, other sessions\' work, recent results and in-progress items', async () => {
  // Another session: one task still open, one finished with a result.
  await prompt('other', 'ajustar o boletim do louza');
  await prompt('other2', 'corrigir a rematrícula');
  await runHook(ws, api, 'on-stop.mjs', { session_id: 'other2', hook_event_name: 'Stop', last_assistant_message: '## Feito\n\nCorrigi a **rematrícula** de 2027: três contratos voltaram ao convênio.' });

  const out = await sessionStart('s11');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(ctx, /Módulos: louza, agent-context\n/);
  // Clock times, so the block reads the same in the next session and the prompt cache reuses it.
  assert.match(ctx, /Em andamento em outras sessões[\s\S]*TASK-FAKE1-1 · louza · \d{2}\/\d{2} \d{2}:\d{2} · ajustar o boletim do louza/);
  assert.match(ctx, /Resultados recentes:\n- \d{2}\/\d{2} \d{2}:\d{2} · corrigir a rematrícula → Feito Corrigi a rematrícula de 2027: três contratos voltaram ao convênio\./);
  assert.doesNotMatch(ctx, /há \d+ [hd]|agora há pouco/);
  assert.match(ctx, /LOUZA-WIP-1 \(02\/05\) · Rematricula 2027 half done/);
  assert.doesNotMatch(ctx, /OLD-WIP/);
  assert.match(ctx, /PROTOCOLO \(as etapas aparecem na tela pelos hooks; não as narre\)/);
  assert.match(ctx, /search <palavras em inglês>/);
  assert.ok(state('s11').sessionContext);
});

test('after session start the prompt hook skips the module list and the list-modules call', async () => {
  await sessionStart('s12');
  const before = api.routes('modules').length;
  const out = await prompt('s12', 'pedido do louza');
  assert.equal(api.routes('modules').length, before);
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /Módulos:/);
  // The protocol came once with the session: the prompt carries only the task line (and hits).
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /PROTOCOLO/);
  assert.match(out.hookSpecificOutput.additionalContext, /Tarefa TASK-FAKE\d-\d \(módulo louza\) aberta pelo hook/);
  assert.equal(api.routes('tasks/start').at(-1).body.module, 'louza');
});

test('on-stop saves the final answer from the transcript when the input lacks it', async () => {
  await prompt('s13', 'pedido');
  const transcript = path.join(ws.base, 't.jsonl');
  const lines = [
    { type: 'user', message: { role: 'user', content: 'pedido' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Vou olhar.' }, { type: 'tool_use', id: 'x', name: 'Bash', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Pronto: o `on-stop` grava o [resultado](x.md).' }] } },
  ];
  fs.writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  await runHook(ws, api, 'on-stop.mjs', { session_id: 's13', hook_event_name: 'Stop', transcript_path: transcript });
  assert.equal(api.routes('tasks/step').at(-1).body.step, 'resultado: Pronto: o on-stop grava o resultado.');
});

test('outside every project the hooks stay silent and never call the API', async () => {
  const scratch = path.join(ws.base, 'scratch');
  fs.mkdirSync(scratch);
  const outside = (name, payload) => new Promise((resolve, reject) => {
    const env = { ...process.env, CONTEXT_API_URL: api.url, CONTEXT_API_TOKEN: 'test', CLAUDE_PROJECT_DIR: scratch, TEMP: ws.tmp, TMP: ws.tmp, TMPDIR: ws.tmp, CONTEXT_SYNC_RULES: '0', NODE_NO_WARNINGS: '1' };
    const child = spawn(process.execPath, [hook(name)], { env, cwd: scratch });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (status) => (status === 0 ? resolve(out.trim()) : reject(new Error(`${name} exit ${status}`))));
    child.stdin.end(JSON.stringify({ session_id: 'out1', cwd: scratch, ...payload }));
  });
  assert.equal(await outside('on-session-start.mjs', { hook_event_name: 'SessionStart' }), '');
  assert.equal(await outside('on-prompt.mjs', { hook_event_name: 'UserPromptSubmit', prompt: 'oi' }), '');
  assert.equal(await outside('on-edit-guard.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(scratch, 'x') } }), '');
  assert.equal(await outside('on-stop.mjs', { hook_event_name: 'Stop' }), '');
  assert.equal(api.calls.length, 0);
});

test('without the token in the environment the hooks read it from <root>/.claude/settings.local.json', async () => {
  fs.mkdirSync(path.join(ws.root, '.claude'));
  fs.writeFileSync(path.join(ws.root, '.claude', 'settings.local.json'), JSON.stringify({ env: { CONTEXT_API_TOKEN: 'from-file' } }));
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(req.headers.authorization); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('[]'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const env = { ...process.env, CONTEXT_API_URL: `http://127.0.0.1:${server.address().port}/v1/context`, CLAUDE_PROJECT_DIR: ws.root, TEMP: ws.tmp, TMP: ws.tmp, TMPDIR: ws.tmp, CONTEXT_SYNC_RULES: '0', NODE_NO_WARNINGS: '1' };
  delete env.CONTEXT_API_TOKEN;
  await new Promise((resolve) => {
    const child = spawn(process.execPath, [hook('on-session-start.mjs')], { env, cwd: ws.root });
    child.on('close', resolve);
    child.stdin.end(JSON.stringify({ session_id: 'tok', cwd: path.join(ws.root, 'louza'), hook_event_name: 'SessionStart' }));
  });
  server.close();
  assert.ok(seen.length > 0);
  assert.ok(seen.every((h) => h === 'Bearer from-file'));
});

test('session start shows the hygiene report while it has findings', async () => {
  api.setHygiene({ id: 'HYGIENE-REPORT', knowledge_type: 'technical_debt', summary: 'Hygiene 15/10/2026: 2 stale tasks (2 closed), 4 duplicate pairs.' });
  const ctx = (await sessionStart('s14')).hookSpecificOutput.additionalContext;
  assert.match(ctx, /Faxina da base:\n- Hygiene 15\/10\/2026: 2 stale tasks \(2 closed\), 4 duplicate pairs\. \(detalhes: .* get HYGIENE-REPORT --project global\)/);
  api.setHygiene({ id: 'HYGIENE-REPORT', knowledge_type: 'current_behavior', summary: 'Hygiene: nothing to do.' });
  assert.doesNotMatch((await sessionStart('s15')).hookSpecificOutput.additionalContext, /Faxina/);
});

test('a Maestro continuity block stays out of the task and the search', async () => {
  await prompt('s17', 'Corrija o boletim do louza\n\n<maestro-continuity>\nRecent history: User: refatore o financeiro inteiro\n</maestro-continuity>');
  assert.equal(api.routes('tasks/start').at(-1).body.desc, 'Corrija o boletim do louza');
  assert.equal(api.routes('search').at(-1).query.q, 'corrija boletim louza');
});

test('a background-task notification continues the task without searching the base', async () => {
  await prompt('s16', 'corrija o boletim do louza');
  const searches = api.routes('search').length;
  const out = await prompt('s16', ['<task-notification>', '<task-id>abc</task-id>', '<status>completed</status>', '</task-notification>'].join(String.fromCharCode(10)));
  assert.equal(api.routes('search').length, searches);
  assert.equal(api.routes('tasks/step').at(-1).body.step, 'aviso de tarefa em segundo plano');
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /Da base/);
  assert.equal(state('s16').lastDesc, 'corrija o boletim do louza');
});

test('a short acknowledgement opens no task and searches nothing; if the turn works, on-stop records it', async () => {
  await sessionStart('s17');
  await prompt('s17', 'corrija o boletim do louza');
  await stop('s17');
  const starts = api.routes('tasks/start').length;
  const searches = api.routes('search').length;
  const out = await prompt('s17', 'Sim, pode!');
  assert.equal(api.routes('tasks/start').length, starts);
  assert.equal(api.routes('search').length, searches);
  assert.match(out.hookSpecificOutput.additionalContext, /Pedido curto: sem tarefa nem busca/);
  // The turn did work (a Bash call): on-stop opens, records and closes the task.
  const file = transcript('s17', [['ls', 'a']]);
  const done = await stopWith('s17', file);
  const start = api.routes('tasks/start').at(-1);
  assert.equal(api.routes('tasks/start').length, starts + 1);
  assert.equal(start.body.desc, 'Sim, pode! (continuação: corrija o boletim do louza)');
  assert.match(done.systemMessage, /fechada\(s\)/);
  // A short prompt with no work leaves nothing behind.
  await prompt('s17', 'valeu');
  await stopWith('s17', transcript('s17b', []));
  assert.equal(api.routes('tasks/start').length, starts + 1);
});

test('strong hits carry the start of their details; weak semantic neighbours stay out', async () => {
  const out = await prompt('s30', 'corrija o boletim do louza');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.equal(api.routes('search')[0].query.excerpt, '2');
  // Meaning is measured against the whole request, not only its loose words.
  assert.equal(api.routes('search')[0].query.meaning, 'corrija o boletim do louza');
  assert.match(ctx, /- louza\/LOUZA-BOLETIM-1 · .*\n  ↳ Detalhes de louza: a média pondera 4, 3 e 3\./);
  assert.match(ctx, /≈ louza\/SEM-1/);
  assert.doesNotMatch(ctx, /SEM-NOISE/);
});

test('a hit made of loose words in long details never carries an excerpt', async () => {
  // Three words, all only in the details of WEAK-1 (score 3, hits 3): shown by no one; and a
  // row whose words sit in the summary keeps its excerpt.
  const out = await prompt('s34', 'corrija boletim louza');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.doesNotMatch(ctx, /WEAK-1/);
  assert.match(ctx, /LOUZA-BOLETIM-1 · .*\n  ↳ /);
});

test('the file radar warns once per file, for subagents too, from the index session start saved', async () => {
  api.setPaths([
    { project_id: 'louza', id: 'GOTCHA-PONTO', module: 'louza', knowledge_type: 'technical_debt', summary: 'ponto_dia keeps phantom absences', paths: ['src/ponto/ponto.service.ts'], updated_at: '2026-09-01T00:00:00Z' },
    { project_id: 'qlave', id: 'QLAVE-PONTO', module: 'qlave', knowledge_type: 'system_model', summary: 'another product, same file name', paths: ['ponto.service.ts'], updated_at: '2026-09-01T00:00:00Z' },
  ]);
  await sessionStart('s31');
  await prompt('s31', 'pedido');
  const file = path.join(ws.root, 'louza', 'src', 'ponto', 'ponto.service.ts');
  const first = await edit('s31', { tool_input: { file_path: file, content: 'x' } });
  assert.match(first.hookSpecificOutput.additionalContext, /Radar da base para ponto\.service\.ts[\s\S]*louza\/GOTCHA-PONTO · ponto_dia keeps phantom absences/);
  assert.doesNotMatch(first.hookSpecificOutput.additionalContext, /QLAVE-PONTO/);
  assert.equal(await edit('s31', { tool_input: { file_path: file, content: 'y' } }), null);
  const sub = await edit('s31b', { agent_id: 'a1', tool_input: { file_path: file, content: 'z' } });
  assert.match(sub.hookSpecificOutput.additionalContext, /GOTCHA-PONTO/);
  assert.equal(api.routes('tasks/start').length, 1);
});

test('the radar reads the file of a Codex apply_patch, relative to cwd', async () => {
  api.setPaths([{ project_id: 'louza', id: 'GOTCHA-BOLETO', module: 'louza', knowledge_type: 'technical_debt', summary: 'boleto keeps the old due date', paths: ['src/boleto/boleto.service.ts'], updated_at: '2026-09-01T00:00:00Z' }]);
  await sessionStart('s33');
  await prompt('s33', 'pedido');
  const patch = '*** Begin Patch\n*** Update File: src/boleto/boleto.service.ts\n@@\n-a\n+b\n*** End Patch';
  const out = await edit('s33', { tool_name: 'apply_patch', cwd: path.join(ws.root, 'louza'), tool_input: { command: patch } });
  assert.match(out.hookSpecificOutput.additionalContext, /Radar da base para boleto\.service\.ts[\s\S]*louza\/GOTCHA-BOLETO/);
  const own = await edit('s33', { tool_name: 'apply_patch', cwd: ws.root, tool_input: { command: '*** Begin Patch\n*** Add File: AGENTS.md\n+x\n*** End Patch' } });
  assert.equal(own, null);
});

// agy runs the adapter with the event as its argument and its own payload on stdin.
function agy(event, payload) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env, CONTEXT_API_URL: api.url, CONTEXT_API_TOKEN: 'test', TEMP: ws.tmp, TMP: ws.tmp, TMPDIR: ws.tmp,
      HOME: ws.base, USERPROFILE: ws.base, CONTEXT_SYNC_RULES: '0', NODE_NO_WARNINGS: '1',
    };
    delete env.CLAUDE_PROJECT_DIR;
    const child = spawn(process.execPath, [hook('agy-adapter.mjs'), event], { env, cwd: ws.base });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', () => resolve(JSON.parse(out || 'null')));
    child.stdin.end(JSON.stringify(payload));
  });
}

test('agy: the adapter turns agy events and its transcript into the session, prompt and stop hooks', async () => {
  const transcript = path.join(ws.base, 'transcript_full.jsonl');
  const write = (steps) => fs.writeFileSync(transcript, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`);
  const common = { conversationId: 'c1', workspacePaths: [ws.root.split(path.sep).join('/')], transcriptPath: transcript, modelName: 'gemini' };
  const start = await agy('SessionStart', common);
  assert.match(start.injectSteps[0].ephemeralMessage, /\[managing-system-context\] Início de sessão/);
  const ask = { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\ncorrija o boletim do louza\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nhora local\n</ADDITIONAL_METADATA>' };
  write([ask]);
  const first = await agy('PreInvocation', { ...common, invocationNum: 0, initialNumSteps: 1 });
  assert.match(first.injectSteps[0].ephemeralMessage, /Tarefa TASK-\S+ \(módulo \S+\) aberta pelo hook/);
  assert.equal(api.routes('tasks/start')[0].body.desc, 'corrija o boletim do louza');
  // Later model calls of the same turn: only the task line, so the agent does not open another.
  const again = await agy('PreInvocation', { ...common, invocationNum: 1, initialNumSteps: 1 });
  assert.match(again.injectSteps[0].ephemeralMessage, /^\[managing-system-context\] Tarefa TASK-\S+ .*aberta pelo hook/);
  assert.equal(api.routes('tasks/start').length, 1);
  write([ask, { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Corrigi o boletim do louza.' }]);
  assert.deepEqual(await agy('Stop', { ...common, executionNum: 0, fullyIdle: true, terminationReason: 'NO_TOOL_CALL' }), {});
  assert.deepEqual(api.routes('tasks/finish').map((c) => c.body.status), ['DONE']);
  assert.match(api.routes('tasks/step').at(-1).body.step, /^resultado: Corrigi o boletim do louza\./);
  // Outside a project root the adapter changes nothing.
  assert.deepEqual(await agy('SessionStart', { ...common, conversationId: 'c2', workspacePaths: [ws.tmp.split(path.sep).join('/')] }), {});
});

test('on-stop links the files a turn edited to the rows it saved', async () => {
  await prompt('s32', 'pedido');
  fs.mkdirSync(path.join(ws.root, 'louza', '.git'), { recursive: true });
  const edited = path.join(ws.root, 'louza', 'src', 'ferias', 'ferias.service.ts');
  const lines = [
    { type: 'user', message: { role: 'user', content: 'pedido' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: edited, old_string: 'a', new_string: 'b' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u1', name: 'Bash', input: { command: 'node context-cli.mjs upsert --project louza --file - <<EOF\n[{"id":"LOUZA-FERIAS-9","summary":"x"}]\nEOF' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: '{"status":"ok","results":[{"id":"LOUZA-FERIAS-9","action":"inserted"}]}' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'Feito.' }] } },
  ];
  const file = path.join(ws.base, 's32.jsonl');
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  await stopWith('s32', file);
  const link = api.routes('paths').find((c) => c.method === 'POST');
  assert.equal(link.project, 'louza');
  assert.deepEqual(link.body.items, [{ id: 'LOUZA-FERIAS-9', paths: ['src/ferias/ferias.service.ts'], mode: 'append' }]);
});

test('commits whose subject holds two of the words come with the hits; weaker ones stay out', async () => {
  const out = await prompt('s33', 'corrija o boletim do louza');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.equal(api.routes('search')[0].query.commits, '3');
  assert.match(ctx, /- commit louza@abc1234 · 2026-10-01 · fix\(boletim\): media ponderada do louza/);
  assert.doesNotMatch(ctx, /def9999/);
});

test('session start shows the week\'s digest and the drafts to confirm in place of the module list', async () => {
  api.setDigest({
    days: 7, counts: { louza: 12, projetos: 3 },
    changed: [{ project_id: 'louza', id: 'DEC-BOLETIM', summary: 'Trimester closes by weighted mean', updated_at: '2026-10-15T00:00:00Z' }],
    drafts: [{ project_id: 'louza', id: 'DRAFT-ABC-1', summary: 'Rascunho: ajustar a parcela → feito', updated_at: '2026-10-15T00:00:00Z' }],
    drafts_total: 1,
  });
  const out = await sessionStart('s40');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /Novidades da base \(7 dias · louza 12, projetos 3\):\n- louza\/DEC-BOLETIM · Trimester closes by weighted mean/);
  assert.match(ctx, /Rascunhos abertos \(1; [^)]*\):\n- louza\/DRAFT-ABC-1 · Rascunho: ajustar a parcela/);
  assert.match(ctx, /"supersedes":"<ID do rascunho>"/);
  assert.doesNotMatch(ctx, /Módulos:/);
  // At the root the digest spans every project.
  assert.equal(api.routes('digest')[0].query.project, undefined);
  assert.equal(api.routes('modules').length, 1); // still fetched: the prompt hook guesses modules from its cache
});

test('inside a product the digest covers that product and the cross-project rows', async () => {
  api.setDigest({ days: 7, counts: {}, changed: [], drafts: [], drafts_total: 0 });
  fs.mkdirSync(path.join(ws.root, 'louza-fe'), { recursive: true });
  await runHook(ws, api, 'on-session-start.mjs', { session_id: 's41', hook_event_name: 'SessionStart', source: 'startup', cwd: path.join(ws.root, 'louza-fe') });
  assert.equal(api.routes('digest')[0].query.project, 'louza,projetos');
});

function workTranscript(name, file, { tools = 5, upsert = false, upsertReply = '{"status":"ok","results":[{"id":"X-1","action":"inserted"}]}' } = {}) {
  const lines = [{ type: 'user', message: { role: 'user', content: 'pedido' } }];
  for (let i = 0; i < tools - 1; i++) {
    lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `r${i}`, name: 'Read', input: { file_path: file } }] } });
    lines.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: 'x' }] } });
  }
  lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: file, old_string: 'a', new_string: 'b' } }] } });
  lines.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok' }] } });
  if (upsert) {
    lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u1', name: 'Bash', input: { command: 'node context-cli.mjs upsert --project louza --file - <<EOF\n[{"id":"X-1"}]\nEOF' } }] } });
    lines.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: upsertReply }] } });
  }
  lines.push({ type: 'assistant', message: { content: [{ type: 'text', text: 'Ajustei a parcela de hora extra.' }] } });
  const t = path.join(ws.base, `${name}.jsonl`);
  fs.writeFileSync(t, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return t;
}

test('a turn that edited files and saved nothing leaves a draft for the next session', async () => {
  await prompt('s42', 'ajustar a parcela de hora extra do louza');
  fs.mkdirSync(path.join(ws.root, 'louza', '.git'), { recursive: true });
  const file = path.join(ws.root, 'louza', 'src', 'parcela.service.ts');
  const out = await stopWith('s42', workTranscript('s42', file));
  const draft = api.routes('upsert').find((c) => c.body.module === 'drafts');
  assert.equal(draft.project, 'louza');
  assert.equal(draft.body.id, 'DRAFT-FAKE1-1');
  assert.equal(draft.body.phase, 'queued');
  assert.equal(draft.body.no_similar, true);
  assert.match(draft.body.summary, /^Rascunho: ajustar a parcela de hora extra do louza → Ajustei a parcela de hora extra\./);
  assert.match(draft.body.details, /Arquivos editados: src\/parcela\.service\.ts/);
  assert.match(draft.body.keywords, /parcela/);
  const link = api.routes('paths').find((c) => c.method === 'POST');
  assert.deepEqual(link.body.items, [{ id: 'DRAFT-FAKE1-1', paths: ['src/parcela.service.ts'], mode: 'append' }]);
  assert.match(out.systemMessage, /rascunho louza\/DRAFT-FAKE1-1 \(a consolidação o transforma em nota/);
});

test('no draft for a quick fix, for a turn that saved its knowledge, or for files outside the root', async () => {
  const inRoot = path.join(ws.root, 'louza', 'src', 'a.ts');
  await prompt('s43', 'pedido');
  await stopWith('s43', workTranscript('s43', inRoot, { tools: 2 }));
  await prompt('s44', 'pedido');
  await stopWith('s44', workTranscript('s44', inRoot, { upsert: true }));
  await prompt('s45', 'pedido');
  await stopWith('s45', workTranscript('s45', path.join(ws.base, 'fora', 'b.ts')));
  assert.equal(api.routes('upsert').filter((c) => c.body.module === 'drafts').length, 0);
});

test('an upsert the API refused saved nothing: the draft is still written', async () => {
  await prompt('s46', 'ajustar o boletim do louza');
  const file = path.join(ws.root, 'louza', 'src', 'boletim.ts');
  await stopWith('s46', workTranscript('s46', file, { upsert: true, upsertReply: 'Exit code 1\n{"error":"Summary exceeds maximum limit of 250 characters"}' }));
  assert.equal(api.routes('upsert').filter((c) => c.body.module === 'drafts').length, 1);
});

test('a word hit far in meaning from the prompt stays out; one close in meaning stays', async () => {
  const out = await prompt('s35', 'corrija o boletim do louza');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.doesNotMatch(ctx, /LOOSE-1/);
  assert.match(ctx, /LOUZA-BOLETIM-1/);
});

test('a strong word hit only somewhat close in meaning shows without its excerpt', async () => {
  const out = await prompt('s36', 'corrija o boletim do louza');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /- louza\/NEAR-1 · Boletim louza near but not about it\n(?!  ↳)/);
});

test('a hit shows its graph neighbour under it and says when its files changed after it', async () => {
  const out = await prompt('s37', 'corrija o boletim do louza');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.match(ctx, /- louza\/LOUZA-BOLETIM-1 · .* ⚠ arquivo mudou depois desta nota: louza@abc1234 \(2026-10-10\)/);
  assert.match(ctx, /\n  ↔ contradiz louza\/LOUZA-BOLETIM-OLD · Old rule: simple mean/);
});

test('the file radar warns when an open note\'s file changed after it', async () => {
  api.setPaths([{ project_id: 'louza', id: 'DEBT-MEDIA', module: 'louza', knowledge_type: 'technical_debt', phase: 'queued', summary: 'Average ignores recovery',
    paths: ['src/boletim/media.ts'], updated_at: '2026-09-01T00:00:00Z', stale: { repo: 'louza', sha: 'ccccccc', date: '2026-10-12', subject: 'fix' } }]);
  await sessionStart('s38');
  await prompt('s38', 'pedido');
  const out = await edit('s38', { tool_input: { file_path: path.join(ws.root, 'louza', 'src', 'boletim', 'media.ts'), content: 'x' } });
  assert.match(out.hookSpecificOutput.additionalContext, /louza\/DEBT-MEDIA · Average ignores recovery ⚠ arquivo mudou depois desta nota: louza@ccccccc \(2026-10-12\)/);
});

test('a commit far in meaning stays out; a draft the request touches comes with how to confirm it', async () => {
  const out = await prompt('s39', 'corrija o boletim do louza');
  const ctx = out.hookSpecificOutput.additionalContext;
  assert.equal(api.routes('search')[0].query.drafts, '1');
  assert.doesNotMatch(ctx, /fff1111/);
  assert.match(ctx, /- rascunho louza\/DRAFT-T-1 · Rascunho: ajustar o boletim do louza → feito em parte \(trabalho que terminou sem upsert; ao concluir, grave a linha real com "supersedes":"DRAFT-T-1"\)/);
});

test('editing a file a draft covers shows the draft in the radar', async () => {
  api.setPaths([{ project_id: 'louza', id: 'DRAFT-T-2', module: 'drafts', knowledge_type: 'current_behavior', phase: 'queued', summary: 'Rascunho: média do boletim', paths: ['src/boletim/media.ts'], updated_at: '2026-10-15T00:00:00Z', draft: true }]);
  await sessionStart('s40b');
  await prompt('s40b', 'pedido');
  const out = await edit('s40b', { tool_input: { file_path: path.join(ws.root, 'louza', 'src', 'boletim', 'media.ts'), content: 'x' } });
  assert.match(out.hookSpecificOutput.additionalContext, /- rascunho louza\/DRAFT-T-2 · Rascunho: média do boletim \(trabalho que terminou sem upsert/);
});

test('a benchmark session saves its result where no later search or session start reads it', async () => {
  await prompt('s41', 'pedido');
  await runHook(ws, api, 'on-stop.mjs', { session_id: 's41', hook_event_name: 'Stop', last_assistant_message: 'Resposta do teste.' }, { CONTEXT_BENCH: '1' });
  const step = api.routes('tasks/step').at(-1).body.step;
  assert.match(step, /^ab-test resultado: Resposta do teste\./);
});

test('the search reads the whole prompt: identifiers named late in a long request go first', () => {
  const long = `${'Preciso que você olhe com calma o fluxo inteiro da matrícula, desde o cadastro até a cobrança, e me diga '.repeat(2)}por que o erro E4012 aparece em matricula.service.ts`;
  const words = searchWords(cleanPrompt(long, Infinity));
  assert.equal(words.length, 10);
  assert.deepEqual(words.slice(0, 2), ['e4012', 'matricula.service.ts']);
  assert.equal(cleanPrompt(long).length, 160);
});

test('a request naming a product searches it (with projetos and global) and the whole base in parallel', async () => {
  await prompt('s42d', 'corrija o boletim do louza');
  const searches = api.routes('search').slice(-2).map((c) => c.query.project ?? null).sort();
  assert.deepEqual(searches, ['louza,projetos,global', null].sort());
});

test('a note already shown in this context is named, not repeated, until the context is compacted', async () => {
  const first = (await prompt('s47', 'corrija o boletim do louza')).hookSpecificOutput.additionalContext;
  assert.match(first, /- louza\/LOUZA-BOLETIM-1 · Boletim do louza/);
  const second = (await prompt('s47', 'e o boletim do louza no segundo trimestre?')).hookSpecificOutput.additionalContext;
  assert.doesNotMatch(second, /- louza\/LOUZA-BOLETIM-1 · /);
  assert.match(second, /já mostrados nesta sessão, sem mudança: louza\/LOUZA-BOLETIM-1/);
  await runHook(ws, api, 'on-session-start.mjs', { session_id: 's47', hook_event_name: 'SessionStart', source: 'compact' });
  const third = (await prompt('s47', 'corrija o boletim do louza')).hookSpecificOutput.additionalContext;
  assert.match(third, /- louza\/LOUZA-BOLETIM-1 · Boletim do louza/);
});

test('units go in whole while they fit the budget; the first always goes in', () => {
  const u = (n, size) => ({ name: n, lines: ['x'.repeat(size)] });
  const { kept, left } = packUnits([u('a', 500), u('b', 400), u('c', 50)], 600);
  assert.deepEqual(kept.map((x) => x.name), ['a', 'c']);
  assert.deepEqual(left.map((x) => x.name), ['b']);
  assert.equal(packUnits([u('big', 5000)], 600).kept.length, 1);
});

test('the session start stays within its budget and says what was left out', async () => {
  const changed = Array.from({ length: 40 }, (_, i) => ({ project_id: 'louza', id: `NOTE-${i}`, summary: `Decision number ${i} about the louza boletim, long enough to weigh in the budget of the session` }));
  api.setDigest({ days: 7, counts: { louza: 40 }, changed, drafts: [], drafts_total: 0 });
  const out = await runHook(ws, api, 'on-session-start.mjs', { session_id: 's48', hook_event_name: 'SessionStart', source: 'startup' });
  const ctx = out.hookSpecificOutput.additionalContext;
  const variable = ctx.slice(0, ctx.indexOf('PROTOCOLO'));
  assert.ok(variable.length < SESSION_BUDGET + 600, `variable part ${variable.length}`);
  assert.match(ctx, /- \+\d+ fora do limite de contexto/);
  assert.match(ctx, /PROTOCOLO/);
  api.setDigest(null);
});

test('commits come from the products the request names; at the root with none named, no commits', async () => {
  await prompt('s42b', 'corrija o boletim do louza');
  const named = api.routes('search').at(-1).query;
  assert.equal(named.commit_projects, 'louza');
  assert.equal(named.commits, '3');
  await prompt('s42c', 'pode começar o plano de melhorias');
  const none = api.routes('search').at(-1).query;
  assert.equal(none.commits, '0');
  assert.equal(none.commit_projects, undefined);
});

test('on-prompt warns the user (systemMessage only) when the session context is large', async () => {
  const usage = (n) => ({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 10, cache_read_input_tokens: n, cache_creation_input_tokens: 0, output_tokens: 5 } } });
  const file = path.join(ws.base, 'big.jsonl');
  fs.writeFileSync(file, [usage(100_000), usage(520_000)].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const out = await runHook(ws, api, 'on-prompt.mjs', { session_id: 'big', hook_event_name: 'UserPromptSubmit', prompt: 'Corrija o boletim do louza', transcript_path: file });
  assert.match(out.systemMessage, /contexto em 520k tokens/);
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /contexto em/);
  // Codex transcript: token_count last_token_usage; below the threshold there is no warning.
  const codex = path.join(ws.base, 'codex.jsonl');
  fs.writeFileSync(codex, JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 90_000, cached_input_tokens: 80_000 } } } }) + '\n');
  const small = await runHook(ws, api, 'on-prompt.mjs', { session_id: 'cx', hook_event_name: 'UserPromptSubmit', prompt: 'Corrija o boletim do louza', transcript_path: codex });
  assert.doesNotMatch(small.systemMessage, /contexto em/);
});

test('a development request gets the playbook pointer and the confirmed product playbook, once per session', async () => {
  api.setPlaybook({ id: 'PLAYBOOK-PROJETOS', module: 'playbook', phase: 'implemented', summary: 's', details: 'Checks: npm test. Deploy: push main.' });
  const first = await runHook(ws, api, 'on-prompt.mjs', { session_id: 'dev1', hook_event_name: 'UserPromptSubmit', prompt: 'Implemente a exportação do boletim do louza' });
  const ctx = first.hookSpecificOutput.additionalContext;
  assert.match(ctx, /rules[\\/]desenvolvimento\.md/);
  assert.match(ctx, /Checks: npm test/);
  const again = await runHook(ws, api, 'on-prompt.mjs', { session_id: 'dev1', hook_event_name: 'UserPromptSubmit', prompt: 'Implemente agora a importação' });
  assert.doesNotMatch(again.hookSpecificOutput.additionalContext, /desenvolvimento\.md/);
  // A draft playbook stays out; a plain fix gets nothing.
  api.setPlaybook({ id: 'PLAYBOOK-PROJETOS', module: 'drafts', phase: 'queued', summary: 's', details: 'DRAFT TEXT' });
  const draft = await runHook(ws, api, 'on-prompt.mjs', { session_id: 'dev2', hook_event_name: 'UserPromptSubmit', prompt: 'Crie a tela de matrícula do louza' });
  assert.doesNotMatch(draft.hookSpecificOutput.additionalContext, /DRAFT TEXT/);
  assert.match(draft.hookSpecificOutput.additionalContext, /Sem PLAYBOOK-\w+ confirmado/);
  const fix = await runHook(ws, api, 'on-prompt.mjs', { session_id: 'dev3', hook_event_name: 'UserPromptSubmit', prompt: 'Corrija o boletim do louza' });
  assert.doesNotMatch(fix.hookSpecificOutput.additionalContext, /desenvolvimento\.md/);
  api.setPlaybook(null);
});

test('a session opened in the home folder belongs to the root the hooks are installed in', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-home-'));
  const root = path.join(base, 'Documents', 'projetos');
  const scriptsDir = path.join(root, '.agents', 'skills', 'managing-system-context', 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  const home = path.join(base, 'home');
  const other = path.join(home, 'Downloads');
  fs.mkdirSync(other, { recursive: true });
  const saved = { dir: process.env.CLAUDE_PROJECT_DIR, flag: process.env.CONTEXT_HOME_ROOT };
  delete process.env.CLAUDE_PROJECT_DIR;
  delete process.env.CONTEXT_HOME_ROOT;
  try {
    assert.equal(installedRoot(scriptsDir), root);
    assert.equal(installedRoot(path.join(base, 'dev', 'capacious-extremis', 'scripts')), null, 'a development clone has no root');
    assert.equal(projectRoot({ cwd: home }, { home, scriptsDir }), root);
    assert.equal(projectRoot({ cwd: other }, { home, scriptsDir }), null, 'only the home folder itself');
    assert.equal(projectRoot({ cwd: home }, { home, scriptsDir: path.join(base, 'dev', 'capacious-extremis', 'scripts') }), null);
    process.env.CLAUDE_PROJECT_DIR = home;
    assert.equal(projectRoot({ cwd: other }, { home, scriptsDir }), root, 'a scratch folder of a home session');
    process.env.CONTEXT_HOME_ROOT = '0';
    assert.equal(projectRoot({ cwd: home }, { home, scriptsDir }), null, 'CONTEXT_HOME_ROOT=0 turns it off');
  } finally {
    for (const [k, v] of [['CLAUDE_PROJECT_DIR', saved.dir], ['CONTEXT_HOME_ROOT', saved.flag]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});
