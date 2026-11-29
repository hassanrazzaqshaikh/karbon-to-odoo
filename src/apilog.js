// Logs every outgoing API call to Karbon and Odoo: the request and the response, one pair of lines per call.
// Goes to the console (and so to the Vercel function logs) and, when running locally, to logs/api.log as JSON lines.
//   API_LOG     = full (default: request and response bodies) | summary (one line per call, no bodies) | off
//   API_LOG_MAX = how many characters of each body to keep (default 2000); longer bodies are cut with a note.
// Secrets are never logged: Karbon's tokens travel in headers (not logged), and the caller passes Odoo requests
// with the password / API key already replaced (see redactOdooArgs).
import fs from 'node:fs';
import path from 'node:path';

const MODE = ['full', 'summary', 'off'].includes((process.env.API_LOG || '').toLowerCase()) ? process.env.API_LOG.toLowerCase() : 'full';
const MAX = Number.parseInt(process.env.API_LOG_MAX, 10) > 0 ? Number.parseInt(process.env.API_LOG_MAX, 10) : 2000;
// Vercel's file system is read-only, so there the console is the only place.
const FILE = process.env.VERCEL ? null : path.resolve('logs', 'api.log');
let sequence = 0;

const clip = (value) => {
  if (value === undefined) return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > MAX ? `${text.slice(0, MAX)}… [${text.length - MAX} more characters]` : text;
};

function writeFile(entry) {
  if (!FILE) return;
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.appendFileSync(FILE, `${JSON.stringify(entry)}\n`);
  } catch (err) {
    console.error(`[api] could not write ${FILE}: ${err.message}`);
  }
}

// Odoo JSON-RPC args carry the password or API key: execute_kw as [db, uid, password, ...], login and
// authenticate as [db, login, password, ...]. The third item is always the secret.
export function redactOdooArgs(service, method, args) {
  if (!Array.isArray(args)) return args;
  if ((service === 'object' && method === 'execute_kw') || (service === 'common' && ['login', 'authenticate'].includes(method))) {
    return args.map((arg, i) => (i === 2 ? '***' : arg));
  }
  return args;
}

// Wraps one call: logs the request, runs it, logs the response (or the error) with status and duration.
// describe = { service: 'karbon' | 'odoo', action: 'GET /Invoices?...' | 'account.move search_read', request }.
// run returns { status, body } (body = the parsed response, logged in full mode).
export async function logged(describe, run) {
  if (MODE === 'off') return (await run()).body;
  const id = ++sequence;
  const started = Date.now();
  const tag = `[api ${id}] ${describe.service}`;
  console.log(`${tag} → ${describe.action}${MODE === 'full' && describe.request !== undefined ? ` ${clip(describe.request)}` : ''}`);
  try {
    const { status, body, size } = await run();
    const ms = Date.now() - started;
    console.log(`${tag} ← ${status} ${ms}ms${size != null ? ` ${size}B` : ''}${MODE === 'full' ? ` ${clip(body) ?? ''}` : ''}`);
    writeFile({ at: new Date(started).toISOString(), id, service: describe.service, action: describe.action, request: MODE === 'full' ? clip(describe.request) : undefined, status, ms, size, response: MODE === 'full' ? clip(body) : undefined });
    return body;
  } catch (err) {
    const ms = Date.now() - started;
    console.log(`${tag} ✗ ${err.status ?? 'error'} ${ms}ms ${err.message}`);
    writeFile({ at: new Date(started).toISOString(), id, service: describe.service, action: describe.action, request: MODE === 'full' ? clip(describe.request) : undefined, status: err.status ?? 'error', ms, error: err.message });
    throw err;
  }
}
