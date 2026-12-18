import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { functionPath, serveWith, once } from '../supabase/functions/_shared/edge-adapter.mjs';
import { apiUrlFor, validRef, defaultSettingsFile, mergeSettings, chooseToken, conflictingUrl } from '../scripts/setup-supabase.mjs';

test('the Edge Function routes on the path after its name', () => {
  assert.equal(functionPath('/functions/v1/context/health'), '/health');
  assert.equal(functionPath('/context/knowledge/A-1'), '/knowledge/A-1');
  assert.equal(functionPath('/context'), '/');
  assert.equal(functionPath('/contexts/x'), '/contexts/x', 'only the whole function name');
});

test('serveWith hands method, path, query, lower-case headers and body to a Node-style handler', async () => {
  let seen;
  const handle = async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seen = { method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() };
    res.writeHead(201, { 'Content-Type': 'application/json', 'Content-Length': 11 });
    res.end('{"ok":true}');
  };
  const res = await serveWith(handle, new Request('https://x.supabase.co/functions/v1/context/upsert?project=p', {
    method: 'POST', headers: { Authorization: 'Bearer t' }, body: '{"id":"A"}',
  }));
  assert.deepEqual(seen, { method: 'POST', url: '/upsert?project=p', auth: 'Bearer t', body: '{"id":"A"}' });
  assert.equal(res.status, 201);
  assert.deepEqual(await res.json(), { ok: true });
});

test('a handler that throws becomes a JSON 500', async () => {
  const res = await serveWith(async () => { throw new Error('boom'); }, new Request('https://x/context/health'));
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'boom' });
});

test('once() prepares a single time and retries after a failure', async () => {
  let calls = 0;
  const ready = once(async () => { calls++; if (calls === 1) throw new Error('db not ready'); return 'ok'; });
  await assert.rejects(ready(), /db not ready/);
  assert.equal(await ready(), 'ok');
  assert.equal(await ready(), 'ok');
  assert.equal(calls, 2);
});

test('setup-supabase: URL, ref check, settings file and token reuse', () => {
  assert.equal(apiUrlFor('abcdefghijklmnopqrst'), 'https://abcdefghijklmnopqrst.supabase.co/functions/v1/context');
  assert.equal(validRef('abcdefghijklmnopqrst'), true);
  assert.equal(validRef('abc; rm -rf /'), false);
  assert.equal(validRef('ABCDEFGHIJKLMNOPQRST'), false);
  const root = path.resolve(path.sep, 'w', 'projetos');
  assert.equal(defaultSettingsFile(path.join(root, '.agents', 'skills', 'managing-system-context'), '/h'),
    path.join(root, '.claude', 'settings.local.json'));
  assert.equal(defaultSettingsFile(path.resolve(path.sep, 'dev', 'capacious-extremis'), path.join(path.sep, 'h')),
    path.join(path.sep, 'h', '.claude', 'settings.json'));
  const merged = mergeSettings({ permissions: { allow: ['x'] }, env: { OTHER: '1' } }, 'https://u', 'tok');
  assert.deepEqual(merged, { permissions: { allow: ['x'] }, env: { OTHER: '1', CONTEXT_API_URL: 'https://u', CONTEXT_API_TOKEN: 'tok' } });
  assert.deepEqual(chooseToken({ env: { CONTEXT_API_URL: 'https://u', CONTEXT_API_TOKEN: 'old' } }, 'https://u', () => 'new'), { token: 'old', reused: true });
  assert.deepEqual(chooseToken({ env: { CONTEXT_API_URL: 'https://other', CONTEXT_API_TOKEN: 'old' } }, 'https://u', () => 'new'), { token: 'new', reused: false });
  assert.deepEqual(chooseToken({}, 'https://u', () => 'new'), { token: 'new', reused: false });
  assert.equal(conflictingUrl({ env: { CONTEXT_API_URL: 'https://mine/v1/context' } }, 'https://u'), 'https://mine/v1/context');
  assert.equal(conflictingUrl({ env: { CONTEXT_API_URL: 'https://u' } }, 'https://u'), null);
  assert.equal(conflictingUrl({}, 'https://u'), null);
});
