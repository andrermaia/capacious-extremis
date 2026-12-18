// Supabase Edge Function "context": the knowledge-base API of the managing-system-context skill.
// The server code is the same file the Node deployment runs (../_shared/server.mjs); this entry
// only adapts Deno.serve to it. Secrets: CONTEXT_API_TOKEN (set it with `supabase secrets set`);
// the database comes from SUPABASE_DB_URL, which every Edge Function receives.
// Deploy: node scripts/setup-supabase.mjs --project-ref <ref>  (see SUPABASE.md)
import { handle, prepare } from '../_shared/server.mjs';
import { serveWith, once } from '../_shared/edge-adapter.mjs';

const ready = once(() => prepare({ longLived: false }));

Deno.serve(async (request: Request) => {
  try {
    await ready();
  } catch (err) {
    return Response.json({ status: 'degraded', error: `database not ready: ${(err as Error).message}` }, { status: 503 });
  }
  return serveWith(handle, request, { name: 'context' });
});
