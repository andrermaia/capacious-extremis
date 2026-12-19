#!/usr/bin/env node
// Puts the knowledge-base API on a Supabase project and points this machine at it.
// Usage: node scripts/setup-supabase.mjs --project-ref <ref> [--settings <file>] [--dry-run] [--skip-deploy] [--force] [--yes]
//
// 1. a random CONTEXT_API_TOKEN (kept when this machine already points at the same project);
// 2. `supabase secrets set` (through a temporary env file, never the command line);
// 3. `supabase functions deploy context` (the function creates its tables on first call,
//    with row level security on, so the project's public key reads nothing);
// 4. CONTEXT_API_URL and CONTEXT_API_TOKEN in the "env" block of the settings file
//    (<root>/.claude/settings.local.json, or ~/.claude/settings.json without a root);
// 5. GET /health, then an authorized GET /modules.
// The token is never printed. Needs the Supabase CLI (`npx supabase`, logged in once with
// `npx supabase login`). See SUPABASE.md.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_REL = ['.agents', 'skills', 'managing-system-context'];

export const apiUrlFor = (ref) => `https://${ref}.supabase.co/functions/v1/context`;
export const validRef = (ref) => /^[a-z0-9]{20}$/.test(String(ref || ''));

// <root>/.claude/settings.local.json when the skill sits at <root>/.agents/skills/managing-system-context,
// else the user settings (the CLI and the hooks read both, see api-config.mjs).
export function defaultSettingsFile(skillDir = SKILL_DIR, home = os.homedir()) {
  const parts = path.resolve(skillDir).split(path.sep);
  if (parts.slice(-3).join('/') === SKILL_REL.join('/')) {
    return path.join(parts.slice(0, -3).join(path.sep), '.claude', 'settings.local.json');
  }
  return path.join(home, '.claude', 'settings.json');
}

// A machine already pointing at another API (a self-hosted server, another project) is not
// switched silently: that would cut it off from the memory it uses today.
export function conflictingUrl(settings, url) {
  const current = settings?.env?.CONTEXT_API_URL;
  return current && current !== url ? current : null;
}

// Keeps everything already in the file; only the two variables change.
export function mergeSettings(settings, url, token) {
  const out = { ...(settings || {}) };
  out.env = { ...(out.env || {}), CONTEXT_API_URL: url, CONTEXT_API_TOKEN: token };
  return out;
}

// The token already used for this very project survives a re-run; anything else gets a new one.
export function chooseToken(settings, url, random = () => crypto.randomBytes(32).toString('base64url')) {
  const env = settings?.env || {};
  return env.CONTEXT_API_URL === url && env.CONTEXT_API_TOKEN ? { token: env.CONTEXT_API_TOKEN, reused: true } : { token: random(), reused: false };
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw new Error(`${file} is not valid JSON: ${err.message}`);
  }
}

function supabase(cliArgs, { dryRun, yes }) {
  // Recent CLIs refuse to change a hosted project from an agent run unless --yes is given;
  // pass it only when the person asked for this setup.
  const args = yes ? [...cliArgs, '--yes'] : cliArgs;
  const shown = `npx supabase ${args.join(' ')}`;
  if (dryRun) { console.log(`[dry-run] ${shown}`); return; }
  console.log(`> ${shown}`);
  // npx is a .cmd on Windows, which Node only spawns through a shell; every argument here is
  // fixed text, the validated project ref or a temporary path.
  const full = ['-y', 'supabase', ...args];
  const opts = { cwd: SKILL_DIR, stdio: 'inherit' };
  // Node warns (DEP0190) when an argument array meets shell: true, so Windows gets one quoted line.
  const r = process.platform === 'win32'
    ? spawnSync(['npx', ...full].map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)).join(' '), { ...opts, shell: true, windowsHide: true })
    : spawnSync('npx', full, { ...opts, windowsHide: true });
  if (r.status !== 0) {
    throw new Error(`${shown} failed (exit ${r.status}). Not logged in? Run: npx supabase login. "Confirmation required" above? `
      + 'An agent run needs --yes, given only after the person agreed to set up this project.');
  }
}

async function check(url, token) {
  let health = null;
  for (let i = 0; i < 12; i++) {
    try {
      const res = await fetch(`${url}/health`);
      health = await res.json().catch(() => null);
      if (res.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 5000));
  }
  if (!health || health.status !== 'ok') throw new Error(`GET ${url}/health did not answer ok: ${JSON.stringify(health)}`);
  const res = await fetch(`${url}/modules?project=setup-check`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`GET /modules answered ${res.status}: the token in the settings and the function secret differ`);
  return health;
}

async function main(argv) {
  const opt = { dryRun: argv.includes('--dry-run'), skipDeploy: argv.includes('--skip-deploy'), force: argv.includes('--force'), yes: argv.includes('--yes') };
  const val = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const ref = val('--project-ref');
  if (!validRef(ref)) {
    console.error('Usage: node scripts/setup-supabase.mjs --project-ref <ref> [--settings <file>] [--dry-run] [--skip-deploy] [--force] [--yes]\n'
      + 'The ref is the 20 lowercase letters/digits in https://<ref>.supabase.co (Project Settings > General).');
    process.exit(2);
  }
  const settingsFile = path.resolve(val('--settings') || defaultSettingsFile());
  const url = apiUrlFor(ref);
  const settings = readJson(settingsFile);
  const current = conflictingUrl(settings, url);
  if (current && !opt.force) {
    console.error(`[setup-supabase] ${settingsFile} already points at ${current}. Writing ${url} there would switch this `
      + 'machine to another base. Use --settings <other file> to try the project elsewhere, or --force to switch.');
    process.exit(3);
  }
  const { token, reused } = chooseToken(settings, url);
  console.log(`Project ${ref} -> ${url}\nSettings: ${settingsFile} (${reused ? 'token kept' : 'new token'})`);

  if (!opt.skipDeploy) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-supabase-'));
    const envFile = path.join(tmp, 'secrets.env');
    try {
      fs.writeFileSync(envFile, `CONTEXT_API_TOKEN=${token}\n`, { mode: 0o600 });
      supabase(['secrets', 'set', '--env-file', envFile, '--project-ref', ref], opt);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    supabase(['functions', 'deploy', 'context', '--project-ref', ref, '--no-verify-jwt'], opt);
  }

  if (opt.dryRun) { console.log(`[dry-run] would write CONTEXT_API_URL and CONTEXT_API_TOKEN to ${settingsFile}`); return; }
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, `${JSON.stringify(mergeSettings(settings, url, token), null, 2)}\n`);
  const health = await check(url, token);
  console.log(`Ready: ${url} (database ${health.database}). Open a new agent session to load the hooks' context.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => { console.error(`[setup-supabase] ${err.message}`); process.exit(1); });
}
