// Bridges a Fetch API Request (Deno.serve in a Supabase Edge Function) to the Node-style
// handle(req, res) of server.mjs, so one server file serves both runtimes. Plain JavaScript
// with Web APIs only: the tests run it under Node.
import { Buffer } from 'node:buffer';

// A function named "context" is reached at https://<ref>.supabase.co/functions/v1/context/...;
// the path the server routes on is what follows the function name.
export function functionPath(pathname, name = 'context') {
  const prefix = new RegExp(`^(?:/functions/v1)?/${name}(?=/|$)`);
  return pathname.replace(prefix, '') || '/';
}

// Answers one request with handle(). Any failure becomes a JSON 500, never an unhandled rejection.
export async function serveWith(handle, request, { name = 'context' } = {}) {
  const url = new URL(request.url);
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : Buffer.alloc(0);
  const headers = {};
  request.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
  const req = {
    method: request.method,
    url: functionPath(url.pathname, name) + url.search,
    headers,
    async *[Symbol.asyncIterator]() {
      if (body.length) yield body;
    },
  };
  return new Promise((resolve) => {
    let status = 200;
    let head = {};
    const res = {
      writeHead(code, h = {}) { status = code; head = h; return res; },
      setHeader(k, v) { head[k] = v; },
      end(chunk) {
        const out = new Headers();
        for (const [k, v] of Object.entries(head)) out.set(k, String(v));
        resolve(new Response(chunk ?? null, { status, headers: out }));
      },
    };
    Promise.resolve()
      .then(() => handle(req, res))
      .catch((err) => resolve(Response.json({ error: String(err?.message || err) }, { status: 500 })));
  });
}

// prepare() runs once per instance; a failed attempt (database not ready) is retried on the
// next request instead of failing every later request of that instance.
export function once(prepare) {
  let pending = null;
  return async () => {
    pending ||= prepare().catch((err) => { pending = null; throw err; });
    return pending;
  };
}
