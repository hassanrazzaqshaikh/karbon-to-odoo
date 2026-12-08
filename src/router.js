// Every page and API route of KarboSync, in one place. The local server (src/server.js) and the single Vercel
// function (api/index.js) both hand each request to route().
// On Vercel, vercel.json rewrites every path to /api/index?__route=<path>, so the original path arrives as __route
// (one function for the whole app keeps it within the Hobby plan's functions-per-deployment limit).
import {
  handleApp,
  handleClientFields,
  handleCompanies,
  handleInvoiceDetail,
  handleInvoices,
  handleLogin,
  handleLoginPage,
  handleLogout,
  handlePartners,
  handlePortfolioSettings,
  handlePostingPreview,
  handlePush,
  handleSettings,
} from './app.js';
import { handleHealth, handleStatus, send } from './http.js';

// [method or null for any, path, handler]
const ROUTES = [
  ['GET', '/', handleApp],
  ['GET', '/login', handleLoginPage],
  [null, '/api/login', handleLogin],
  [null, '/api/logout', handleLogout],
  ['GET', '/api/companies', handleCompanies],
  ['GET', '/api/invoices', handleInvoices],
  ['GET', '/api/invoice', handleInvoiceDetail],
  [null, '/api/partners', handlePartners],
  [null, '/api/client-fields', handleClientFields],
  [null, '/api/posting-preview', handlePostingPreview],
  [null, '/api/settings', handleSettings],
  [null, '/api/portfolio-settings', handlePortfolioSettings],
  [null, '/api/push', handlePush],
  ['GET', '/status', handleStatus],
  ['GET', '/health', handleHealth],
];

function pathOf(req) {
  const url = new URL(req.url, 'http://localhost');
  const routed = url.searchParams.get('__route');
  const path = routed !== null ? `/${routed.replace(/^\/+/, '')}`.replace(/\/+$/, '') || '/' : url.pathname;
  // /api/index itself (called directly, or rewritten to itself) is the app page.
  return path === '/api/index' ? '/' : path;
}

export async function route(req, res) {
  const path = pathOf(req);
  const match = ROUTES.find(([method, p]) => p === path && (!method || method === req.method));
  if (match) return match[2](req, res);
  return send(res, 404, { error: 'Not found' });
}
