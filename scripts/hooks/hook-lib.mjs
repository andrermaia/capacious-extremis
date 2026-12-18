// Shared helpers for the Claude Code hooks that enforce the
// managing-system-context protocol. Zero dependencies (Node >= 22).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configuredApiUrl } from '../api-config.mjs';

export const STAGE = {
  CONTEXT: 'Etapa 1/3 · Contexto',
  TASK: 'Etapa 2/3 · Tarefa',
  CLOSE: 'Etapa 3/3 · Encerramento',
};

export const CLI = 'node .agents/skills/managing-system-context/scripts/context-cli.mjs';
export const DEFAULT_MODULE = 'general';

// The API address comes from the machine's configuration (scripts/api-config.mjs), never from
// this public repository; '' when none is configured, and then the hooks stay silent.
export function apiUrl() {
  return configuredApiUrl() || '';
}

// Projects that exist in the central knowledge base. Folder prefixes map to them.
const PROJECT_PREFIXES = [
  ['louza', 'louza'],
  ['qlave', 'qlave'],
  ['qoincamera', 'qoincamera'],
  ['qoinpass', 'qoinpass'],
  ['qoinmsg', 'qoinmsg'],
  ['qoinpay', 'qoinpay'],
  ['qoinpoker', 'qpoker'],
  ['qpoker', 'qpoker'],
  ['qoinstore', 'qoinstore'],
  ['qoinsite', 'qoinsite'],
  ['qoinmodel', 'qoinmodel'],
  ['qoinreviews', 'qoinreviews'],
];

export function readStdinJson() {
  try {
    const raw = fs.readFileSync(0, 'utf8');
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

const SKILL_REL = path.join('.agents', 'skills', 'managing-system-context');

// Walk up from the session folder (or CLAUDE_PROJECT_DIR) to the folder that holds the
// skill. null means the session is outside every project — a scratch folder, Temp, a
// smoke test: the hooks then stay out of the way (the universal rules still apply,
// they come from ~/.claude/CLAUDE.md).
export function projectRoot(input, { home = os.homedir(), scriptsDir = SCRIPTS_DIR } = {}) {
  const candidates = [input.cwd, process.env.CLAUDE_PROJECT_DIR].filter(Boolean);
  for (const start of candidates) {
    let dir = path.resolve(start);
    for (;;) {
      if (fs.existsSync(path.join(dir, SKILL_REL))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  // A session opened in the home folder itself (an editor whose workspace is the user folder)
  // belongs to the root these hooks are installed in, so the protocol runs there too; any other
  // folder outside a root (Temp, scratch, smoke tests) stays out. CONTEXT_HOME_ROOT=0 turns it off.
  if (process.env.CONTEXT_HOME_ROOT !== '0' && home) {
    const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    const root = installedRoot(scriptsDir);
    if (root && candidates.some((c) => same(c, home)) && fs.existsSync(path.join(root, SKILL_REL))) return root;
  }
  return null;
}

// The CLI next to these hooks, wherever the skill is installed (project, ~/.agents, plugin).
const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// <root> when these scripts run from <root>/.agents/skills/managing-system-context/scripts, else null
// (a development clone, ~/.agents in the cloud has no root either way).
export function installedRoot(scriptsDir = SCRIPTS_DIR) {
  const parts = path.resolve(scriptsDir).split(path.sep);
  if (parts.slice(-4).join('/') !== '.agents/skills/managing-system-context/scripts') return null;
  const root = parts.slice(0, -4).join(path.sep);
  return root && root !== path.parse(root).root.replace(/[\\/]$/, '') ? root : null;
}
export function cliPath() {
  return path.join(SCRIPTS_DIR, 'context-cli.mjs');
}
export function scriptPath(name) {
  return path.join(SCRIPTS_DIR, name);
}

// A session opened straight in <root>/louza does not load <root>/.claude/settings.local.json,
// so the token may be missing from the environment: read it from the project root then.
export function cliEnv(root) {
  if (process.env.CONTEXT_API_TOKEN || !root) return process.env;
  for (const name of ['settings.local.json', 'settings.json']) {
    try {
      const token = JSON.parse(fs.readFileSync(path.join(root, '.claude', name), 'utf8')).env?.CONTEXT_API_TOKEN;
      if (token) return { ...process.env, CONTEXT_API_TOKEN: token };
    } catch {}
  }
  return process.env;
}

// Derive the knowledge-base project from the working directory.
// <root>/louza-fe -> louza ; <root>/qoinpoker-tv -> qpoker ; <root> itself -> basename(root).
export function detectProject(input, root) {
  const cwd = path.resolve(input.cwd || process.cwd());
  const rel = path.relative(path.resolve(root), cwd);
  const first = rel && !rel.startsWith('..') ? rel.split(/[\\/]/)[0] : '';
  const folder = (first || path.basename(root)).toLowerCase();
  for (const [prefix, project] of PROJECT_PREFIXES) {
    if (folder.startsWith(prefix)) return { project, folder };
  }
  return { project: path.basename(root), folder };
}

export function stateFile(sessionId) {
  const dir = path.join(os.tmpdir(), 'claude-context-hooks');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${sessionId || 'no-session'}.json`);
}

export function loadState(sessionId) {
  try {
    return JSON.parse(fs.readFileSync(stateFile(sessionId), 'utf8'));
  } catch {
    return { tasks: [], contextQueried: false };
  }
}

// Write to a sibling file and rename, so a hook reading the state never sees half a JSON.
export function saveState(sessionId, state) {
  const file = stateFile(sessionId);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, JSON.stringify(state, null, 2));
    fs.rmSync(tmp, { force: true });
  }
}

export function openTasks(state) {
  return (state.tasks || []).filter((t) => !t.finished);
}

export function recordTask(state, task) {
  state.tasks ||= [];
  if (!state.tasks.some((t) => t.id === task.id)) {
    state.tasks.push({ finished: false, startedAt: new Date().toISOString(), ...task });
  }
}

// The module list barely changes, so the last one seen per project lets the prompt
// hook pick the task module without waiting for list-modules.
function modulesCacheFile(project) {
  return path.join(path.dirname(stateFile('modules')), `modules-${project}.json`);
}

export function loadModulesCache(project) {
  try {
    return JSON.parse(fs.readFileSync(modulesCacheFile(project), 'utf8'));
  } catch {
    return null;
  }
}

export function saveModulesCache(project, modules) {
  try {
    fs.writeFileSync(modulesCacheFile(project), JSON.stringify(modules));
  } catch {}
}

// The user prompt becomes the task description: no IDE/system wrappers, one line, short. The
// search reads the whole prompt (max = Infinity): a long request names its file, error or ID late.
// maestro-continuity: the history Maestro hands to another LLM with the user's message; the
// task and the search take only the user's words (the block names the base tasks itself).
export function cleanPrompt(prompt, max = 160) {
  return String(prompt || '')
    .replace(/<(ide_selection|ide_opened_file|system-reminder|pasted_content|maestro-continuity)[^>]*>[\s\S]*?<\/\1>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// Longest module name the prompt mentions as a whole word; DEFAULT_MODULE otherwise.
export function guessModule(prompt, modules) {
  const text = ` ${String(prompt || '').toLowerCase()} `;
  const names = (modules || []).map((m) => String(m.module || '')).filter((n) => n.length >= 4);
  names.sort((a, b) => b.length - a.length);
  const escape = (s) => s.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return names.find((n) => new RegExp(`[^a-z0-9_-]${escape(n)}[^a-z0-9_-]`).test(text)) || DEFAULT_MODULE;
}

// The text of the turn's final answer: the Stop input when Claude Code sends it, else
// the last assistant text in the tail of the transcript (after the last user prompt).
// The last records of the transcript (parsed JSON lines), newest last.
function readTail(file, bytes = 1024 * 1024) {
  if (!file) return [];
  try {
    const fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, size - length);
    fs.closeSync(fd);
    return buf.toString('utf8').split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}

// Tokens the model re-read on the session's last turn (the context size): Claude Code
// message.usage (input + cache read + cache write), Codex token_count last_token_usage
// (input_tokens already counts the cached part). 0 when the transcript has no usage.
export function contextTokens(file) {
  const records = readTail(file, 256 * 1024);
  for (let i = records.length - 1; i >= 0; i--) {
    const rec = records[i];
    const u = rec.type === 'assistant' && rec.message?.usage;
    if (u) return (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    const c = rec.payload?.type === 'token_count' && rec.payload.info?.last_token_usage;
    if (c) return c.input_tokens || 0;
  }
  return 0;
}

// A transcript as events, whichever agent wrote it: { kind: prompt | tool | result | answer }.
// Claude Code {type, message.content}; Codex {type: event_msg, payload: item_completed}; agy
// {step_index, source, type}; Kimi Code {type: turn.prompt | context.append_loop_event}.
const EDIT_TOOL = /^(Edit|Write|MultiEdit|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|create_file)$/;
const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text ?? (typeof x === 'string' ? x : '')).join('\n') : JSON.stringify(c ?? ''));
export function transcriptEvents(records) {
  const out = [];
  const agyPending = [];
  records.forEach((rec, n) => {
    if (rec.message && (rec.type === 'user' || rec.type === 'assistant')) {
      const c = rec.message.content;
      if (rec.type === 'user' && typeof c === 'string') { if (!rec.isMeta) out.push({ kind: 'prompt' }); return; }
      for (const b of Array.isArray(c) ? c : []) {
        if (b?.type === 'text' && rec.type === 'assistant') out.push({ kind: 'answer', text: b.text });
        else if (b?.type === 'tool_use') out.push({ kind: 'tool', id: b.id, name: b.name, command: b.input?.command, file: b.input?.file_path || b.input?.notebook_path });
        else if (b?.type === 'tool_result') out.push({ kind: 'result', id: b.tool_use_id, text: text(b.content) });
      }
    } else if (rec.type === 'event_msg' && rec.payload?.type === 'item_completed') {
      const it = rec.payload.item || {};
      const id = it.id || `codex-${n}`;
      if (it.type === 'UserMessage') out.push({ kind: 'prompt' });
      else if (it.type === 'AgentMessage') out.push({ kind: 'answer', text: text(it.content) });
      else if (it.type === 'CommandExecution') {
        const cmd = Array.isArray(it.command) ? it.command.at(-1) : it.command;
        out.push({ kind: 'tool', id, name: 'shell', command: cmd }, { kind: 'result', id, text: String(it.aggregated_output ?? '') + (it.exit_code ? `\nExit code ${it.exit_code}` : '') });
      } else if (it.type === 'FileChange') {
        for (const f of Object.keys(it.changes || {})) out.push({ kind: 'tool', id: `${id}-${f}`, name: 'Edit', file: f });
      } else if (it.type === 'McpToolCall') out.push({ kind: 'tool', id, name: `${it.server}.${it.tool}` });
    } else if (rec.step_index != null && rec.source) {
      if (rec.type === 'USER_INPUT' && rec.source === 'USER_EXPLICIT') out.push({ kind: 'prompt' });
      else if (rec.type === 'PLANNER_RESPONSE') {
        if (rec.content) out.push({ kind: 'answer', text: rec.content });
        (rec.tool_calls || []).forEach((call, i) => {
          const args = Object.fromEntries(Object.entries(call.args || {}).map(([k, v]) => { try { return [k, JSON.parse(v)]; } catch { return [k, v]; } }));
          const id = `agy-${rec.step_index}-${i}`;
          agyPending.push(id);
          out.push({ kind: 'tool', id, name: call.name, command: args.CommandLine, file: args.AbsolutePath || args.Path || args.TargetFile });
        });
      } else if (rec.type === 'GENERIC' && agyPending.length) {
        // agy answers each call with a GENERIC step, in order.
        out.push({ kind: 'result', id: agyPending.shift(), text: `${rec.content || ''}${rec.error ? `\nerror: ${rec.error}` : ''}` });
      }
    } else if (rec.type === 'turn.prompt') {
      if (!rec.origin?.kind || rec.origin.kind === 'user') out.push({ kind: 'prompt' });
    } else if (rec.type === 'context.append_loop_event') {
      const e = rec.event || {};
      if (e.type === 'content.part' && e.part?.type === 'text') out.push({ kind: 'answer', text: e.part.text });
      else if (e.type === 'tool.call') out.push({ kind: 'tool', id: e.toolCallId, name: e.name, command: e.args?.command, file: e.args?.path || e.args?.file_path });
      else if (e.type === 'tool.result') out.push({ kind: 'result', id: e.toolCallId, text: String(e.result?.output ?? '') });
    }
  });
  return out;
}

// The events after the last user prompt: this turn.
function thisTurn(events) {
  let start = 0;
  for (let i = events.length - 1; i >= 0; i--) if (events[i].kind === 'prompt') { start = i + 1; break; }
  return events.slice(start);
}

// What the agent did with the CLI in this turn (since the last user prompt): how many
// knowledge rows it saved and which tasks it closed by hand. Read from the transcript at
// Stop time, so no hook has to run after every shell command; any of the four agents' formats.
export function turnCliCalls(input) {
  const turn = thisTurn(transcriptEvents(readTail(input.transcript_path)));
  const commands = new Map();
  const results = new Map();
  for (const e of turn) {
    if (e.kind === 'tool' && String(e.command || '').includes('context-cli')) commands.set(e.id, String(e.command));
    else if (e.kind === 'result' && commands.has(e.id)) results.set(e.id, e.text);
  }
  let upserts = 0;
  const finished = [];
  const tools = turn.filter((e) => e.kind === 'tool');
  const toolUses = tools.length;
  const edited = new Set(tools.filter((e) => EDIT_TOOL.test(e.name || '') && e.file).map((e) => String(e.file)));
  const upserted = [];
  for (const [id, command] of commands) {
    const bare = command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
    const out = results.get(id) || '';
    if (/\bupsert\b/.test(bare)) {
      // Only what the API confirmed counts: a refused upsert (summary too long, API down) saved
      // nothing, and counting it would keep the Stop draft from being written.
      const confirmed = (out.match(/\\?"action\\?"\s*:\s*\\?"(inserted|updated|upserted)/g) || []).length;
      const failed = !confirmed && /\\?"error\\?"\s*:|Exit code [1-9]|API (error|timeout)/i.test(out);
      const saved = confirmed || (failed ? 0 : (bare.match(/\bupsert\b/g) || []).length);
      const project = command.match(/upsert\b[^\n]*?--project\s+["']?([\w-]+)/)?.[1];
      const ids = [...command.matchAll(/"id"\s*:\s*"([^"]+)"|--id\s+["']?([^\s"']+)/g)].map((m) => m[1] || m[2]);
      if (saved && project && ids.length) upserted.push({ project, ids: [...new Set(ids)] });
      upserts += saved;
    }
    if (/\btask-finish\b/.test(bare)) {
      for (const m of command.matchAll(/task-finish\b[^\n]*?--id\s+["']?(TASK-[A-Z0-9]+-\d+)[^\n]*?(?:--status\s+["']?([A-Z]+))?/g)) {
        finished.push({ id: m[1], status: m[2] || 'DONE' });
      }
    }
  }
  return { upserts, finished, toolUses, edited: [...edited], upserted };
}

export function finalAnswer(input) {
  if (typeof input.last_assistant_message === 'string' && input.last_assistant_message.trim()) return input.last_assistant_message;
  // The last answer of this turn, in any of the four formats; parts of one message come joined.
  const turn = thisTurn(transcriptEvents(readTail(input.transcript_path, 512 * 1024)));
  let last = -1;
  for (let i = turn.length - 1; i >= 0; i--) if (turn[i].kind === 'answer' && String(turn[i].text || '').trim()) { last = i; break; }
  if (last < 0) return null;
  let first = last;
  while (first > 0 && turn[first - 1].kind === 'answer') first--;
  return turn.slice(first, last + 1).map((e) => e.text).join('\n').trim() || null;
}

// One line, no markdown, for the task's current_step ("resultado: ...").
export function outcomeLine(text, max = 230) {
  const plain = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}(#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s?)/gm, '')
    .replace(/(\*\*|__|\*|_)(\S[^*_]*?)\1/g, '$2')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return null;
  if (plain.length <= max) return plain;
  const cutAt = plain.lastIndexOf(' ', max - 1);
  return `${plain.slice(0, cutAt > max * 0.6 ? cutAt : max - 1)}…`;
}

export const PROJECTS = 'louza, qlave, qoincamera, qoinpass, qoinmsg, qoinpay, qpoker, qoinstore, qoinsite, qoinmodel, qoinreviews, projetos';

// The whole protocol, sent once per session (session start, and again after compaction).
// The stages show on screen through the hooks' messages, so the agent does not narrate them.
export function protocolText(project) {
  const p = `--project ${project}`;
  return [
    'PROTOCOLO (as etapas aparecem na tela pelos hooks; não as narre):',
    `- Contexto: o hook de cada pedido já busca na base pelas palavras do pedido e mostra os itens achados. Para ir além: ${CLI} query ${p} --module <módulo> · ${CLI} search <palavras em inglês> ${p} (--all = todos os projetos) · ${CLI} get <ID> ${p} (nota longa: --grep <palavras> traz só os trechos com elas)`,
    `- Mapa de sistemas e dependências (ids ENT-*): ${CLI} impact <ENT-ID> ${p} = o que é afetado se ele mudar ou cair · neighbours <ID> = todas as ligações.`,
    '- Tarefa: o hook abre e fecha sozinho; não rode task-start nem task-finish.',
    // A short doctrine pays for itself: the billion-context study measured re-reads falling 62% from the doctrine text alone.
    '- Contexto enxuto: não releia o que já leu nem repita a busca que o hook já fez (releia só se o arquivo mudou ou o contexto foi compactado); leia arquivos grandes por trechos (offset/limit) e procure com grep antes de abrir; varredura ampla vai para um subagente, que devolve só a conclusão; saída longa de teste ou build, filtre (tail, grep das falhas) em vez de trazê-la inteira.',
    // Measured 18-26/10/2026: 648 model turns did nothing but call the CLI (441 of them upserts).
    `- Encerramento: se surgiu decisão, modelo ou débito, grave numa chamada só, em paralelo com a última ferramenta que você já ia chamar (commit, teste, push), na mesma mensagem: uma rodada só para gravar relê o contexto inteiro. ${CLI} upsert ${p} --file - <<'EOF'`,
    '  [{"id":"<ID>","module":"<m>","feature":"<f>","type":"architecture_decision|system_model|current_behavior|future_revision|technical_debt","phase":"implemented|in_progress|queued|deprioritized","progress":"XX/YY (só em in_progress)","summary":"<inglês, até 250 caracteres>","keywords":"<6 a 10 palavras-chave em português, separadas por vírgula>","details":"<opcional>","supersedes":"<ID antigo que este substitui, opcional>","links":"<opcional: depends_on:ID, contradicts:ID, refers_to:ID>"}]',
    '  EOF',
    `- Tarefa travada: ${CLI} task-finish ${p} --id <TASK_ID> --status BLOCKED.`,
    'Subagentes ficam fora do protocolo: passe a eles o contexto e grave você o que descobrirem.',
    `Projetos (--project): ${PROJECTS}. Fato de um produto vai no projeto dele (--project louza, qoinstore, qoinpass…), mesmo trabalhando na raiz; projetos é só para o que cruza produtos. A API compartilhada é o padrão do CLI: não passe --api-url nem --no-api.`,
  ].join('\n');
}

// Words of the prompt worth searching: no stop words, no short noise, at most 8.
const STOP_WORDS = new Set(('a o as os um uma uns umas de do da dos das em no na nos nas por para pra com sem que se e ou mas como ' +
  'mais menos muito pouco ja já nao não sim isso isto esse essa este esta aquele aquela ele ela eles elas eu voce você voces vocês ' +
  'me te nos lhe meu minha seu sua nosso nossa ao aos pelo pela pelos pelas qual quais quando onde porque porquê quem ' +
  'ser estar ter fazer faca faça pode posso preciso quero queria gostaria favor por-favor agora hoje tambem também ainda ' +
  'the and for with from that this what how why when where can could should would please make have has').split(' '));

// Short acknowledgements ("ok", "sim, pode", "valeu!") carry nothing to search and often no
// work at all: the prompt hook opens no task for them (the Stop hook records one if the turn
// ends up using tools).
const TRIVIAL = new Set(('ok okay okk sim não nao obrigado obrigada obg valeu vlw beleza blz certo perfeito show top ' +
  'ótimo otimo entendi isso pode segue continue continua siga vai bora manda fechado combinado bom boa dia tarde noite ' +
  'oi olá ola tudo bem legal massa claro exato verdade thanks thx yes no').split(' '));

export function isTrivialPrompt(prompt) {
  const text = String(prompt || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').trim();
  if (!text || text.length > 30) return false;
  const words = text.split(/\s+/);
  return words.length <= 4 && words.every((w) => TRIVIAL.has(w));
}

// The words a search uses. Identifiers (a digit, _, . or - inside: file names, error codes, IDs,
// versions) go first, wherever they are in the prompt; then the other words in order. 8 words,
// 10 for a long prompt.
export function searchWords(prompt, max = String(prompt || '').length > 160 ? 10 : 8) {
  const words = String(prompt || '').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_.-]*/gu) || [];
  const seen = new Set();
  const ids = [];
  const plain = [];
  for (const w of words) {
    const clean = w.replace(/[.-]+$/, '');
    if (clean.length < 4 && !/\d/.test(clean)) continue;
    if (STOP_WORDS.has(clean) || seen.has(clean)) continue;
    seen.add(clean);
    (/[\d_.-]/.test(clean) ? ids : plain).push(clean);
  }
  return [...ids, ...plain].slice(0, max);
}

// The few best hits of the automatic search, in a few hundred characters. The score
// counts 3 per word found in the summary, id or Portuguese keywords and 1 per word found
// only in the details: from three words up a hit needs 5 (two strong matches, or one
// strong and two weak), so loose words in long notes do not flood the context.
// A hit is strong when two of its words sit in the summary, id or keywords: score - hits =
// 2 per such word (+1 per word in module or feature), so loose words in long details never
// make a row strong. Semantic thresholds for the prompt are stricter than the API's: a prompt
// is not a question and carries noise.
const STRONG = 4;
// Measured 16/10/2026 on real prompts: word hits unrelated to the prompt 0.78-0.82 in meaning,
// the right rows 0.82-0.90 (multilingual-e5-small, query vs passage).
const RELEVANT = 0.82;
const RELEVANT_TOP = 0.80;
// An excerpt costs ~420 characters: only for rows clearly about the prompt (the right rows
// measured 0.86-0.90; a noisy top word hit 0.815).
const EXCERPT_MIN = 0.845;
// Commit subjects are short: the same bar as word hits, measured on the same prompts.
// Calibrated 17/10/2026 on 12 real prompts after the commits got vectors: short subjects sit
// close in meaning (0.83-0.91) whether they matter or not, so this cuts only the clearly off
// ones; the real filter is the product scope (commitProjects).
const COMMIT_RELEVANT = 0.845;

// The products a request names (folder prefixes and a few aliases), for the commits' scope.
const PRODUCT_ALIASES = { louzia: 'louza', 'pia-máter': 'louza', 'pia-mater': 'louza', piamater: 'louza', idface: 'qoinpass', sponte: 'louza' };
export function productsNamed(words) {
  const found = new Set();
  for (const w of words.map((x) => String(x).toLowerCase())) {
    if (PRODUCT_ALIASES[w]) found.add(PRODUCT_ALIASES[w]);
    for (const [prefix, project] of PROJECT_PREFIXES) if (w.startsWith(prefix)) found.add(project);
  }
  return [...found];
}
// The API's full-text search says how many rare-enough words sit in summary, id or keywords.
const strength = (k) => (k.strong != null ? 2 * k.strong : (k.score ?? 3 * k.hits) - (k.hits ?? 0));
const SEMANTIC_IN_PROMPT = 0.865;
const MAP_MODULE = 'mapa';
const SEMANTIC_STRONG = 0.88;

// One hop of the base's graph under the row it hangs from, and the warning that an open
// note's files changed after it was written (maybe fixed since).
const EDGE_LABEL = {
  'depends_on|out': 'depende de', 'depends_on|in': 'é base de', 'contradicts|out': 'contradiz', 'contradicts|in': 'contradito por',
  'refers_to|out': 'cita', 'refers_to|in': 'citado por',
  // The map of entities and dependencies (17/10/2026).
  'calls|out': 'chama', 'calls|in': 'é chamado por', 'notifies|out': 'avisa', 'notifies|in': 'recebe aviso de',
  'auth_via|out': 'autentica via', 'auth_via|in': 'autentica', 'stores_in|out': 'guarda em', 'stores_in|in': 'guarda dados de',
  'runs_on|out': 'roda em', 'runs_on|in': 'hospeda', 'deploys_via|out': 'publica via', 'deploys_via|in': 'publica',
};
export const draftLine = (d) => `- rascunho ${d.project_id}/${d.id} · ${String(d.summary || '').replace(/\s+/g, ' ').slice(0, 120)} `
  + `(trabalho que terminou sem upsert; ao concluir, grave a linha real com "supersedes":"${d.id}")`;
export const staleNote = (stale) => (stale ? ` ⚠ arquivo mudou depois desta nota: ${stale.repo}@${stale.sha} (${stale.date})` : '');

// shown: what this session's context already holds ({ "project|id": updated_at }), kept in the
// hook state and emptied when the context is (session start, compaction, clear). A row already
// shown and unchanged is named, not repeated; the object is updated with what goes out now.
// null for agents whose injections last one turn only (agy).
export function hitsBlock(data, words, ownTaskIds = new Set(), shown = null) {
  const isNew = (key, version = '') => !shown || shown[key] !== String(version || '');
  const repeated = [];
  const fresh = (k) => {
    if (isNew(`${k.project_id}|${k.id}`, k.updated_at)) return true;
    repeated.push(`${k.project_id}/${k.id}`);
    return false;
  };
  const minScore = words.length >= 3 ? 5 : 3;
  const minTaskHits = Math.max(2, Math.ceil(words.length / 2));
  const cut = (s, n) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };
  const ranked = (data?.knowledge || [])
    // Rules are already in CLAUDE.md; bootstrap-scan rows only list build files.
    .filter((k) => (k.score ?? 3 * k.hits) >= minScore && !['rules', 'hygiene'].includes(k.module) && !/^Discovered module /.test(k.summary || ''))
    // The API's rank (word score weighed by meaning) when it sends one; else equal word
    // scores put the row closer in meaning to the prompt first.
    .sort((a, b) => (a.rank != null && b.rank != null ? b.rank - a.rank
      : (b.score ?? 3 * b.hits) - (a.score ?? 3 * a.hits) || (b.similarity ?? 0) - (a.similarity ?? 0)));
  // A word hit far in meaning from the prompt (API similarity) only shared loose words: out,
  // except the best one, which only needs to clear a lower bar. Without similarity, all stay.
  const fits = ranked
    .filter((k, i) => k.similarity == null || k.similarity >= RELEVANT || (i === 0 && k.similarity >= RELEVANT_TOP))
    .filter(fresh);
  // A row of the entity map (module mapa) describes a system in general: it takes a free slot,
  // never a note's (measured 17/10/2026: ENT-EXT-SPONTE pushed out the Sponte sync procedure).
  const notes = fits.filter((k) => k.module !== MAP_MODULE).slice(0, 5);
  const knowledge = [...notes, ...fits.filter((k) => k.module === MAP_MODULE).slice(0, Math.min(1, 5 - notes.length))];
  const tasks = (data?.tasks || []).filter((t) => t.hits >= minTaskHits && !ownTaskIds.has(t.id) && /^resultado:/i.test(t.current_step || '')
    && isNew(`task|${t.id}`, t.updated_at)).slice(0, 2);
  // Rows close in meaning that no word reached (API semantic layer), after the word hits.
  const seen = new Set(knowledge.map((k) => `${k.project_id}|${k.id}`));
  const similar = (data?.semantic || [])
    .filter((k) => k.similarity >= SEMANTIC_IN_PROMPT && !seen.has(`${k.project_id}|${k.id}`) && !['rules', 'hygiene', MAP_MODULE].includes(k.module))
    .filter(fresh)
    .slice(0, Math.min(2, Math.max(0, 5 - knowledge.length)));
  // A strong hit brings the start of its details, so the agent rarely needs a get turn.
  let excerpts = 0;
  const withExcerpt = (line, k, strong) => {
    if (!strong || !k.excerpt || excerpts >= 2) return [line];
    excerpts++;
    return [line, `  ↳ ${cut(k.excerpt, 420)}`];
  };
  // Commits whose subject holds two of the words (or one, for a one-word prompt): what changed
  // and when; with vectors, the far in meaning stay out like word hits do.
  const commits = (data?.commits || [])
    .filter((c) => c.score >= Math.min(6, 3 * words.length) && (c.similarity == null || c.similarity >= COMMIT_RELEVANT))
    .filter((c) => isNew(`commit|${c.sha}`))
    .slice(0, 2);
  // Unconfirmed work the request touches: whoever resumes it saves the real row.
  const drafts = (data?.drafts || []).filter((d) => isNew(`${d.project_id}|${d.id}`, d.updated_at)).slice(0, 1);
  const again = [...new Set(repeated)].slice(0, 5);
  const againLine = again.length ? [`- já mostrados nesta sessão, sem mudança: ${again.join(', ')}`] : [];
  // Graph neighbours pass the same meaning bar as word hits.
  const related = (data?.related || []).filter((r) => r.similarity == null || r.similarity >= RELEVANT).slice(0, 2);
  const relatedOf = (k) => related.filter((r) => r.for === `${k.project_id}|${k.id}`)
    .map((r) => `  ↔ ${EDGE_LABEL[`${r.kind}|${r.dir}`] || r.kind} ${r.project_id}/${r.id} · ${cut(r.summary, 110)}`);
  // Each hit is a unit (its line, excerpt and neighbours), in order of value; units go in whole
  // while they fit the prompt budget, and what does not fit is named, not shown.
  const units = [
    ...knowledge.map((k, i) => ({ key: `${k.project_id}|${k.id}`, version: k.updated_at, name: `${k.project_id}/${k.id}`,
      lines: [...withExcerpt(`- ${k.project_id}/${k.id} · ${cut(k.summary, 170)}${staleNote(k.stale)}`, k,
        i < 2 && strength(k) >= STRONG && (k.similarity == null || k.similarity >= EXCERPT_MIN)), ...relatedOf(k)] })),
    ...similar.map((k) => ({ key: `${k.project_id}|${k.id}`, version: k.updated_at, name: `${k.project_id}/${k.id}`,
      lines: withExcerpt(`- ≈ ${k.project_id}/${k.id} · ${cut(k.summary, 170)}`, k, k.similarity >= SEMANTIC_STRONG) })),
    ...tasks.map((t) => ({ key: `task|${t.id}`, version: t.updated_at, name: t.id,
      lines: [`- tarefa ${t.project_id}/${t.id} · ${cut(t.task_description, 60)} → ${cut(String(t.current_step).replace(/^resultado:\s*/i, ''), 110)}`] })),
    ...commits.map((c) => ({ key: `commit|${c.sha}`, version: '', name: `${c.repo}@${String(c.sha).slice(0, 7)}`,
      lines: [`- commit ${c.repo}@${String(c.sha).slice(0, 7)} · ${c.date} · ${cut(c.subject, 120)}`] })),
    ...drafts.map((d) => ({ key: `${d.project_id}|${d.id}`, version: d.updated_at, name: `${d.project_id}/${d.id}`, lines: [draftLine(d)] })),
  ];
  const { kept, left } = packUnits(units, PROMPT_BUDGET);
  if (shown) for (const u of kept) shown[u.key] = String(u.version || '');
  if (!kept.length) return again.length ? [`Da base: ${againLine[0].slice(2)}.`] : [];
  return [
    `Da base (busca automática pelo pedido; detalhes: ${CLI} get <ID> --project <projeto>):`,
    ...kept.flatMap((u) => u.lines),
    ...(left.length ? [`- fora do limite de contexto (use get): ${left.map((u) => u.name).join(', ')}`] : []),
    ...againLine,
  ];
}

// Context budgets in characters (~2.1 per token in this mix of Portuguese, English and code):
// what the prompt hook adds per request, and the session start's variable part (the protocol
// comes on top of it).
export const PROMPT_BUDGET = 2200;
export const SESSION_BUDGET = 3200;

// Units ({ lines: [...] }) in order, each whole or not at all, while the total fits the budget.
// The first unit always goes in (a single long note is still the best answer).
export function packUnits(units, budget) {
  const kept = [];
  const left = [];
  let used = 0;
  for (const u of units) {
    const size = u.lines.join('\n').length + 1;
    if (kept.length && used + size > budget) { left.push(u); continue; }
    kept.push(u);
    used += size;
  }
  return { kept, left };
}

// --- File radar: rows of the base linked to files (paths), kept as a local index by the
// session-start hook, looked up by the edit hook with no network call.
const GENERIC_FILES = new Set(['index.ts', 'index.js', 'index.tsx', 'page.tsx', 'layout.tsx', 'route.ts', 'main.ts', 'app.module.ts',
  'package.json', 'readme.md', 'ci.yml', 'docker-compose.yml', 'tsconfig.json', '.env', 'dockerfile', 'schema.sql', 'server.mjs', 'config.ts']);

function pathsIndexFile() {
  return path.join(path.dirname(stateFile('paths')), 'paths-index.json');
}

export function savePathsIndex(rows) {
  try { fs.writeFileSync(pathsIndexFile(), JSON.stringify(rows)); } catch {}
}

export function loadPathsIndex() {
  try { return JSON.parse(fs.readFileSync(pathsIndexFile(), 'utf8')); } catch { return []; }
}

// A stored path matches the edited file when the file ends with it (repo-relative or deeper);
// a bare file name counts only when it is not generic (index.ts, page.tsx, package.json…).
export function pathMatches(stored, file) {
  const f = String(file || '').replace(/\\/g, '/').toLowerCase();
  const p = String(stored || '').toLowerCase();
  if (!p || !f) return false;
  if (p.includes('/')) return f === p || f.endsWith(`/${p}`);
  return !GENERIC_FILES.has(p) && f.split('/').pop() === p;
}

// Folder names that differ from the project id; every other project lives in folders named after it.
const PROJECT_DIRS = { qpoker: 'qoinpoker' };
const CROSS_PROJECT = new Set(['projetos', 'global']);

// Rows of another product stay out: a file under louza-fe/ only hears about louza's rows (and the
// cross-project ones), so a bare name like permissoes.ts does not pull qlave's notes.
export function radarFor(file, index, max = 3) {
  const segs = String(file || '').replace(/\\/g, '/').toLowerCase().split('/');
  const products = [...new Set((index || []).map((r) => r.project_id))].filter((p) => !CROSS_PROJECT.has(p));
  const owners = products.filter((p) => segs.some((s) => s.startsWith(PROJECT_DIRS[p] || p)));
  return (index || [])
    .filter((r) => !owners.length || owners.includes(r.project_id) || CROSS_PROJECT.has(r.project_id))
    .filter((r) => (r.paths || []).some((p) => pathMatches(p, file)))
    .sort((a, b) => (b.knowledge_type === 'technical_debt') - (a.knowledge_type === 'technical_debt') || String(b.updated_at).localeCompare(String(a.updated_at)))
    .slice(0, max);
}

// The file path relative to its git repository (or to the projects root), so a link made in
// one clone or worktree matches the same file in another.
export function repoRelative(file, root) {
  let dir = path.dirname(path.resolve(file));
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return path.relative(dir, path.resolve(file)).split(path.sep).join('/').toLowerCase();
    const parent = path.dirname(dir);
    if (parent === dir || (root && path.resolve(dir) === path.resolve(root))) break;
    dir = parent;
  }
  return path.relative(root || path.dirname(file), path.resolve(file)).split(path.sep).join('/').toLowerCase();
}

export function upsertReminder(taskId) {
  return `Lembrete da ${STAGE.CLOSE}: grave numa chamada só (upsert --file -) o que este trabalho decidiu ou revelou ` +
    '(decisão, modelo, débito; summary em inglês, até 250 caracteres), em paralelo com a última ferramenta que você já ia chamar (commit, teste, push), na mesma mensagem, e não numa rodada só para isso. ' +
    `${taskId ? `A ${taskId} fecha sozinha` : 'A tarefa fecha sozinha'} ao fim do turno.`;
}

// Run the context CLI and parse its JSON stdout. Returns { ok, data, error }.
export function runCli(root, args, { timeoutMs = 10000 } = {}) {
  // The hooks read the answer as JSON: --json, since the read commands print text by default.
  const res = spawnSync(process.execPath, [cliPath(), ...args, '--json'], {
    env: cliEnv(root),
    cwd: root,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  return parseCliResult(res);
}

// The hooks' calls to the shared base, made with fetch inside the hook process instead of
// spawning the CLI (one Node start per call cost ~0.3 s; the session start made six). The
// arguments are the CLI's, so a call reads the same either way; the answer is the API's JSON,
// which is also what the CLI prints. A read that fails here gets no local-cache fallback
// (withLocalFallback still covers the module list).
export async function callApi(root, args, { timeoutMs = 8000 } = {}) {
  const [command, ...rest] = args;
  const opts = {};
  const words = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) { words.push(a); continue; }
    const key = a.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--') && key !== 'all') { opts[key] = next; i++; } else opts[key] = true;
  }
  const project = opts.project;
  const base = String(opts['api-url'] || apiUrl()).replace(/\/$/, '');
  const q = (pairs) => pairs.filter(([, v]) => v != null && v !== true).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  let method = 'GET';
  let endpoint;
  let body;
  switch (command) {
    case 'list-modules': endpoint = `modules?${q([['project', project]])}`; break;
    case 'list-tasks': endpoint = `tasks?${q([['project', project], ['status', opts.status && String(opts.status).toUpperCase()], ['limit', opts.limit]])}`; break;
    case 'query': endpoint = `query?${q([['project', project], ['module', opts.module], ['phase', opts.phase], ['type', opts.type]])}`; break;
    case 'get': endpoint = `knowledge/${encodeURIComponent(words[0] || opts.id)}?${q([['project', project]])}`; break;
    case 'search': endpoint = `search?${q([['q', words.join(' ')], ['limit', opts.limit], ['excerpt', opts.excerpt], ['commits', opts.commits], ['commit_projects', opts['commit-projects']], ['meaning', opts.meaning], ['drafts', opts.drafts], ['project', opts.all ? null : opts.projects || [project, 'global'].filter(Boolean).join(',')]])}`; break;
    case 'task-start': method = 'POST'; endpoint = `tasks/start?${q([['project', project]])}`; body = { project_id: project, module: opts.module || 'general', desc: opts.desc || 'Unnamed task' }; break;
    case 'task-step': method = 'POST'; endpoint = `tasks/step?${q([['project', project]])}`; body = { project_id: project, id: opts.id, step: opts.step }; break;
    case 'task-finish': method = 'POST'; endpoint = `tasks/finish?${q([['project', project]])}`; body = { project_id: project, id: opts.id, status: String(opts.status || 'DONE').toUpperCase() }; break;
    default: return runCliAsync(root, args, { timeoutMs });
  }
  return apiRequest(root, method, endpoint, body, { timeoutMs, base });
}

export async function apiRequest(root, method, endpoint, body, { timeoutMs = 8000, base = apiUrl() } = {}) {
  const token = cliEnv(root).CONTEXT_API_TOKEN;
  try {
    const res = await fetch(`${String(base).replace(/\/$/, '')}/${endpoint}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) return { ok: false, error: `API error (${res.status}): ${data?.error || res.statusText}` };
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err.name === 'TimeoutError' ? `API timeout after ${timeoutMs} ms` : err.message };
  }
}

// Same as runCli, without blocking: lets the prompt hook run list-modules and task-start together.
export function runCliAsync(root, args, { timeoutMs = 10000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath(), ...args, '--json'], { cwd: root, env: cliEnv(root), windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (error) => { clearTimeout(timer); resolve(parseCliResult({ error })); });
    child.on('close', (status) => { clearTimeout(timer); resolve(parseCliResult({ stdout, stderr, status })); });
  });
}

function parseCliResult(res) {
  if (res.error) return { ok: false, error: res.error.message };
  const out = (res.stdout || '').trim();
  try {
    const data = JSON.parse(out);
    if (data && typeof data === 'object' && !Array.isArray(data) && data.error) {
      return { ok: false, error: data.error };
    }
    return { ok: true, data };
  } catch {
    // The CLI reports failures as a JSON object on stderr; extract its "error" field.
    const stderr = String(res.stderr || '');
    const fromJson = stderr.match(/"error"\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1];
    if (fromJson) return { ok: false, error: fromJson.replace(/\\n/g, ' ').trim() };
    const firstLine = (s) => String(s || '').split(/\r?\n/).find((l) => l.trim() && !/ExperimentalWarning|trace-warnings|^[{}]$/.test(l.trim())) || '';
    return { ok: false, error: firstLine(out) || firstLine(stderr) || `exit ${res.status}` };
  }
}

// Try the shared API first, then fall back to the local read-only cache.
// Returns { ok, data, source: 'api'|'local', apiUrl, apiError }.
export function runCliWithFallback(root, args) {
  const url = apiUrl();
  const remote = runCli(root, [...args, '--api-url', url], { timeoutMs: 8000 });
  return withLocalFallback(root, args, remote);
}

// Given the API attempt of a read command, fall back to the local cache when it failed.
export function withLocalFallback(root, args, remote) {
  const url = apiUrl();
  if (remote.ok) return { ...remote, source: 'api', apiUrl: url };
  const local = runCli(root, [...args, '--no-api']);
  return { ...local, source: 'local', apiUrl: url, apiError: remote.error };
}

export function sourceFlags(source) {
  return source === 'api'
    ? '(a API compartilhada é o padrão do CLI: não passe --api-url nem --no-api)'
    : '(API fora do ar: leitura cai no cache local .agents/context.db, mas GRAVAÇÃO VAI FALHAR — não invente workaround, avise o usuário)';
}
