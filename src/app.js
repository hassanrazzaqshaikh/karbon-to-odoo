// Invoice picker UI: lists approved Karbon invoices, lets the user tick some, pick an Odoo company and send them.
// Shared by the local server (src/server.js) and the Vercel functions (api/).
import crypto from 'node:crypto';
import { loadConfig } from './config.js';
import { KarbonClient } from './karbon.js';
import { OdooClient } from './odoo.js';
import { createOdooInvoice, findExisting, invoiceRef } from './sync.js';
import { analyticAccounts, canConfigure, lineTimeEntries, companyMapping, defaultIncomeAccount, incomeAccounts, readAccountMap, readPortfolioMap, suggestAccounts, writeCompanyAccountMap, writeCompanyPortfolioMap } from './accounts.js';
import { APP_NAME, BRAND_CSS, BRAND_HEAD, LOGO_SVG, TAGLINE } from './brand.js';
import { send, versionLabel } from './http.js';

const PAGE_SIZE = 100;
const MAX_COMBINED = 50;

// Users sign in with their Odoo login and password (checked against ODOO_DB). Their password is never stored: the
// session is a signed cookie holding their Odoo user id, and Odoo calls keep using the API key, limited to the
// companies the signed-in user may use in Odoo.
const SESSION_COOKIE = 'k2o_session';
const SESSION_HOURS = 8;
const MAX_FAILED_LOGINS = 5;
const LOCKOUT_MINUTES = 5;
const failedLogins = new Map();

let config = null;
let karbon = null;
let odoo = null;

function clients() {
  if (!config) config = loadConfig();
  if (!karbon) karbon = new KarbonClient(config.karbon);
  if (!odoo) odoo = new OdooClient(config.odoo);
  return { config, karbon, odoo };
}

const sameText = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// SESSION_SECRET signs the session cookie; without it a key is derived from ODOO_API_KEY, so rotating either signs
// everyone out.
function sessionKey() {
  const secret = process.env.SESSION_SECRET || process.env.ODOO_API_KEY;
  if (!secret) throw new Error('Set SESSION_SECRET (or ODOO_API_KEY) to enable sign-in');
  return crypto.createHash('sha256').update(`karbon-to-odoo session:${secret}`).digest();
}

const sign = (data) => crypto.createHmac('sha256', sessionKey()).update(data).digest('base64url');

function sessionCookie(req, value, maxAgeSeconds) {
  const secure = process.env.VERCEL || req.headers['x-forwarded-proto'] === 'https';
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

function readSession(req) {
  const cookie = String(req.headers.cookie || '')
    .split(/;\s*/)
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  if (!cookie) return null;
  const [data, signature] = cookie.slice(SESSION_COOKIE.length + 1).split('.');
  if (!data || !signature || !sameText(signature, sign(data))) return null;
  try {
    const session = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    return session.exp > Date.now() ? session : null;
  } catch {
    return null;
  }
}

// Returns the signed-in user, or null after answering: pages redirect to /login, API calls get 401.
function authorized(req, res, { page = false } = {}) {
  const user = readSession(req);
  if (user) return user;
  if (page) {
    res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
    res.end();
  } else {
    send(res, 401, { error: 'Your session has ended, please sign in again' });
  }
  return null;
}

// Companies the signed-in user may use in Odoo that the API user can also invoice into. Read on every call so a
// change to the user's Allowed Companies, or deactivating them, takes effect without signing out.
async function userCompanies(odoo, user, { refresh = false } = {}) {
  const [record] = await odoo.searchRead('res.users', [['id', '=', user.uid]], ['company_id', 'company_ids']);
  if (!record) throw Object.assign(new Error('Your Odoo user is no longer active'), { status: 401 });
  const { list } = await odoo.companies({ refresh });
  return { defaultId: record.company_id[0], list: list.filter((c) => record.company_ids.includes(c.id)) };
}

function readJson(req) {
  // Only JSON is accepted, which a cross-site form cannot send without the browser asking first.
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
    return Promise.reject(new Error('Expected a JSON request body'));
  }
  // Vercel parses JSON bodies itself; the local server hands over the raw stream.
  if (req.body !== undefined) return Promise.resolve(typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body);
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('Request body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function respond(res, label, work) {
  try {
    send(res, 200, await work());
  } catch (err) {
    console.error(`[app ${label}] ${err.message}`);
    send(res, [400, 401, 403, 429].includes(err.status) ? err.status : 500, { error: err.message });
  }
}

const NO_INVOICE_RIGHTS = 'Your Odoo user is not allowed to create customer invoices';
// Every endpoint that writes through the API user checks this itself; the disabled buttons on the page are only a hint.
// canInvoice sits in the signed session cookie, so the browser cannot change it (readSession rejects a bad signature).
// Sessions from before canInvoice existed could only be made by users who passed the check, so missing means allowed.
const mayInvoice = (user) => user.canInvoice !== false;

// Odoo 18+ has has_access; older versions have check_access_rights.
async function canCreateInvoices(client) {
  try {
    return Boolean(await client.execute('account.move', 'has_access', [[], 'create']));
  } catch {
    return Boolean(await client.execute('account.move', 'check_access_rights', ['create', false]));
  }
}

// POST /api/login { login, password } -> checks the Odoo credentials and sets the session cookie.
export async function handleLogin(req, res) {
  if (req.method === 'GET') return handleLoginPage(req, res);
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
  await respond(res, 'login', async () => {
    const body = await readJson(req).catch((err) => {
      throw badRequest(err.message);
    });
    const login = typeof body.login === 'string' ? body.login.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!login || !password) throw badRequest('Enter your Odoo username and password');

    const key = login.toLowerCase();
    let failed = failedLogins.get(key);
    if (failed?.lockedUntil <= Date.now()) {
      failedLogins.delete(key);
      failed = undefined;
    }
    if (failed?.lockedUntil) {
      const minutes = Math.ceil((failed.lockedUntil - Date.now()) / 60000);
      throw Object.assign(new Error(`Too many failed sign-ins. Try again in ${minutes} minute(s).`), { status: 429 });
    }

    const { config, odoo } = clients();
    const userClient = new OdooClient({ ...config.odoo, username: login, apiKey: password });
    const uid = await userClient.rpc('common', 'authenticate', [config.odoo.db, login, password, {}]);
    if (!uid) {
      const fails = (failed?.fails ?? 0) + 1;
      failedLogins.set(key, fails >= MAX_FAILED_LOGINS ? { fails, lockedUntil: Date.now() + LOCKOUT_MINUTES * 60000 } : { fails });
      console.log(`[app login] Failed sign-in for ${login}`);
      throw Object.assign(new Error('Wrong Odoo username or password'), { status: 401 });
    }
    failedLogins.delete(key);

    userClient.uid = uid;
    // Users without invoicing rights may still sign in to look; the page disables sending and /api/push refuses it.
    // The user's password is not kept, so this is checked here, once, and holds until they sign in again.
    const canInvoice = await canCreateInvoices(userClient).catch((err) => {
      console.error(`[app login] invoice rights check failed for ${login}: ${err.message}`);
      return false;
    });
    const [user] = await odoo.searchRead('res.users', [['id', '=', uid]], ['name']);
    const session = { uid, login, name: user?.name || login, canInvoice, canConfigure: await canConfigure(odoo, uid).catch(() => false), exp: Date.now() + SESSION_HOURS * 3600 * 1000 };
    const data = Buffer.from(JSON.stringify(session)).toString('base64url');
    res.setHeader('Set-Cookie', sessionCookie(req, `${data}.${sign(data)}`, SESSION_HOURS * 3600));
    console.log(`[app login] ${login} (uid ${uid}) signed in${canInvoice ? '' : ' without invoicing rights'}`);
    return { ok: true, name: session.name };
  });
}

// POST /api/logout -> clears the session cookie.
export function handleLogout(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
  res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
  send(res, 200, { ok: true });
}

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

// GET /api/companies -> the Odoo companies the signed-in user can invoice into.
export async function handleCompanies(req, res) {
  const user = authorized(req, res);
  if (!user) return;
  await respond(res, 'companies', async () => {
    const { odoo } = clients();
    const { defaultId, list } = await userCompanies(odoo, user, { refresh: true });
    return {
      defaultId,
      companies: list.map((c) => ({ id: c.id, name: c.name, currency: c.currency_id?.[1] ?? null })),
    };
  });
}

// Company and Portfolio are Karbon custom fields on the client (contact or organization). Karbon only returns them
// one client at a time, so each client is fetched once, 8 in parallel, and kept for 15 minutes.
const CLIENT_FIELDS_TTL = 15 * 60 * 1000;
const clientFieldsCache = new Map();

async function clientFields(karbon, keys, { refresh = false } = {}) {
  const now = Date.now();
  const missing = keys.filter((key) => refresh || !(clientFieldsCache.get(key)?.at > now - CLIENT_FIELDS_TTL));
  for (let i = 0; i < missing.length; i += 8) {
    await Promise.all(missing.slice(i, i + 8).map(async (key) => {
      try {
        const { CustomFieldValues = [] } = await karbon.getCustomFieldValues(key);
        const value = (name) => {
          const v = CustomFieldValues.find((f) => f.Name === name)?.Value;
          return (Array.isArray(v) ? v.join(', ') : v) || '';
        };
        clientFieldsCache.set(key, { at: Date.now(), company: value('Company'), portfolio: value('Portfolio') });
      } catch (err) {
        console.error(`[app client-fields] ${key}: ${err.message}`);
      }
    }));
  }
  return Object.fromEntries(keys.map((key) => {
    const hit = clientFieldsCache.get(key);
    return [key, hit ? { company: hit.company, portfolio: hit.portfolio } : null];
  }));
}

// POST /api/client-fields { clientKeys, refresh? } -> { fields: { clientKey: { company, portfolio } | null } }
export async function handleClientFields(req, res) {
  if (!authorized(req, res)) return;
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
  await respond(res, 'client-fields', async () => {
    const body = await readJson(req).catch((err) => {
      throw badRequest(err.message);
    });
    const keys = [...new Set((Array.isArray(body.clientKeys) ? body.clientKeys : []).filter((k) => typeof k === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(k)))];
    if (keys.length > 200) throw badRequest('At most 200 clients at a time');
    const { karbon } = clients();
    return { fields: await clientFields(karbon, keys, { refresh: body.refresh === true }) };
  });
}

// What the page shows about an Odoo invoice. amount is the Odoo amount for this Karbon invoice (see findExisting).
function odooInfo(move) {
  if (!move) return null;
  return {
    id: move.id,
    name: move.name && move.name !== '/' ? move.name : null,
    state: move.state,
    company: move.company_id?.[1] ?? null,
    partner: move.partner_id?.[1] ?? null,
    amount: move.amount ?? null,
    currency: move.currency_id?.[1] ?? null,
  };
}

// GET /api/invoices?skip=N -> one page of approved Karbon invoices, each marked with its Odoo invoice if it exists.
export async function handleInvoices(req, res) {
  if (!authorized(req, res)) return;
  await respond(res, 'invoices', async () => {
    const { karbon, odoo, config } = clients();
    const skip = Math.max(0, Number.parseInt(new URL(req.url, 'http://x').searchParams.get('skip'), 10) || 0);
    const { invoices, total } = await karbon.listApprovedInvoices({ skip, top: PAGE_SIZE });
    // Still list the Karbon invoices when Odoo is unreachable, so the problem shows on the page instead of a blank table.
    let existing = new Map();
    let odooError = null;
    try {
      existing = await findExisting(odoo, invoices);
    } catch (err) {
      console.error(`[app invoices] Odoo check failed: ${err.message}`);
      odooError = err.message;
    }
    return {
      skip,
      total,
      odooError,
      hasMore: invoices.length === PAGE_SIZE,
      odooUrl: config.odoo.url,
      invoices: invoices.map((invoice) => {
        const move = existing.get(invoiceRef(invoice));
        return {
          key: invoice.InvoiceKey,
          number: invoice.InvoiceNumber,
          date: invoice.InvoiceDate?.slice(0, 10) ?? null,
          dueDate: invoice.PaymentDueDate?.slice(0, 10) ?? null,
          client: invoice.Client?.Name ?? '',
          clientKey: invoice.Client?.ClientKey ?? null,
          currency: invoice.CurrencyCode ?? '',
          total: invoice.InvoiceTotal ?? 0,
          odoo: odooInfo(move),
        };
      }),
    };
  });
}

// The date of the timesheet entry behind each invoice line (YYYY-MM-DD or null), in line order. Karbon's invoice
// doesn't link a line to its timesheet entry (its time entry keys are not IndividualTimeEntry keys), so each line is
// matched by description to a timesheet entry of the invoice's work items, or for lines still unmatched, to one the
// client logged without a work item. Descriptions are compared without case, extra spaces or a leading "MM/DD -"; a
// line from an entry with no description reads "Role - Task type". A line equal to the entry's text matches best; a
// line that contains it (people add the date or their initials on the invoice) is next. Among equal matches, the entry
// with the task type and role of the line's invoice time entry (see lineTimeEntries) wins, then billed entries dated
// on or before the invoice date, newest first. Each entry is used once. A line with no match gets no date.
export async function lineDates(karbon, inv) {
  const matches = lineTimeEntries(inv);
  const lines = inv.LineItems ?? [];
  const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/^\d{1,2}\/\d{1,2}(\/\d{2,4})?\s*-\s*/, '');
  const text = (e) => norm(e.Description) || norm(`${e.RoleName} - ${e.TaskTypeName}`);
  const invoiceDate = (inv.InvoiceDate ?? '').slice(0, 10) || '9999-12-31';
  const used = new Set();
  const dates = lines.map(() => null);
  const assign = (entries) => lines.forEach((line, i) => {
    const description = norm(line.Description);
    if (dates[i] || !description) return;
    const own = matches[i]?.entry;
    const fit = (e) => {
      const t = text(e);
      return t === description ? 0 : t.length >= 12 && description.includes(t) ? 1 : -1;
    };
    const score = (e) => [
      fit(e),
      own && e.TaskTypeName === own.TaskTypeName && e.RoleName === own.RoleName ? 0 : 1,
      e.BilledStatus === 'Billed' ? 0 : 1,
      (e.Date ?? '').slice(0, 10) <= invoiceDate ? 0 : 1,
    ];
    const pick = entries
      .filter((e) => !used.has(e.IndividualTimeEntryKey) && fit(e) >= 0)
      .map((e) => [score(e), e])
      .sort(([sa, a], [sb, b]) => sa[0] - sb[0] || sa[1] - sb[1] || sa[2] - sb[2] || sa[3] - sb[3] || String(b.Date).localeCompare(String(a.Date)))[0]?.[1];
    if (!pick) return;
    used.add(pick.IndividualTimeEntryKey);
    dates[i] = pick.Date?.slice(0, 10) ?? null;
  });
  const workKeys = [...new Set((inv.Data ?? []).filter((d) => d.Work?.TimeEntries?.length).map((d) => d.EntityKey))];
  assign((await Promise.all(workKeys.map((key) => karbon.listWorkItemTimeEntries(key)))).flat());
  if (inv.Client?.ClientKey && lines.some((line, i) => !dates[i] && norm(line.Description))) {
    assign((await karbon.listClientTimeEntries(inv.Client.ClientKey)).filter((e) => !e.WorkItemKey));
  }
  return dates;
}

// GET /api/invoice?key=KEY -> one Karbon invoice in full (lines, work items with time entries, services, expenses,
// payments) plus the Odoo invoice it was sent to, for the details window.
export async function handleInvoiceDetail(req, res) {
  const user = authorized(req, res);
  if (!user) return;
  await respond(res, 'invoice', async () => {
    const params = new URL(req.url, 'http://x').searchParams;
    const key = (params.get('key') || '').trim();
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(key)) throw badRequest('A valid invoice key is required');
    const { karbon, odoo } = clients();
    const inv = await karbon.getInvoiceDetails(key);
    // Task types with no income account mapped for the company chosen in the header, so the window can warn.
    let unmappedTaskTypes = [];
    const companyId = positiveInt(params.get('companyId'));
    if (companyId) {
      try {
        const { list } = await userCompanies(odoo, user);
        if (list.some((c) => c.id === companyId)) unmappedTaskTypes = suggestAccounts([inv], (await companyMapping(odoo, companyId)).mapping)[0].unmapped;
      } catch (err) {
        console.error(`[app invoice] mapping check failed: ${err.message}`);
      }
    }
    // The timesheet dates are extra: if Karbon fails to give them, the details still show, without dates.
    const dates = await lineDates(karbon, inv).catch((err) => {
      console.error(`[app invoice] line dates for ${key} failed: ${err.message}`);
      return [];
    });
    let odooDetails = null;
    let odooError = null;
    try {
      odooDetails = odooInfo((await findExisting(odoo, [inv])).get(invoiceRef(inv)));
    } catch (err) {
      odooError = err.message;
    }
    const data = inv.Data ?? [];
    const money = (v) => (v == null ? null : Number(v));
    return {
      key: inv.InvoiceKey,
      number: inv.InvoiceNumber,
      status: inv.InvoiceStatus,
      date: inv.InvoiceDate?.slice(0, 10) ?? null,
      dueDate: inv.PaymentDueDate?.slice(0, 10) ?? null,
      createdAt: inv.CreatedAt ?? null,
      updatedAt: inv.UpdatedAt ?? null,
      currency: inv.CurrencyCode ?? '',
      subTotal: money(inv.InvoiceSubTotal),
      taxTotal: money(inv.InvoiceTaxTotal),
      total: money(inv.InvoiceTotal),
      amountDue: money(inv.TotalAmountDue),
      customNote: inv.DisplayCustomNote ? inv.CustomNote || null : null,
      paymentInstructions: inv.DisplayPaymentInstructions ? inv.PaymentInstructions || null : null,
      client: inv.Client
        ? {
            name: inv.Client.Name ?? '',
            type: inv.Client.ClientType ?? null,
            email: inv.Client.EmailAddress ?? null,
            address: [inv.Client.AddressLine, inv.Client.City, inv.Client.StateProvinceCounty, inv.Client.ZipCode, inv.Client.Country].filter(Boolean).join(', ') || null,
          }
        : null,
      taxes: (inv.TaxLineItems ?? []).map((t) => ({ name: t.TaxName, amount: money(t.TaxValue) })),
      lines: (inv.LineItems ?? []).map((l, i) => ({
        date: dates[i] ?? null,
        description: l.Description ?? '',
        quantity: money(l.Quantity),
        unitPrice: money(l.UnitPrice),
        amount: money(l.Amount),
        taxRate: money(l.TaxRate),
        taxName: l.TaxRateName ?? null,
        entityKey: l.BillableItemEntityKey ?? null,
      })),
      work: data.filter((d) => d.Work).map((d) => ({
        entityKey: d.EntityKey,
        workType: d.Work.WorkType ?? null,
        feeType: d.Work.FeeType ?? null,
        invoiceType: d.Work.InvoiceType ?? null,
        billed: money(d.Work.Billed ?? d.Billed),
        taxName: d.Work.TaxRateName ?? null,
        taxAmount: money(d.Work.TaxAmount),
        timeEntries: (d.Work.TimeEntries ?? []).map((t) => ({ taskType: t.TaskTypeName ?? null, role: t.RoleName ?? null, billed: money(t.Billed) })),
      })),
      services: data.filter((d) => d.Service).map((d) => ({ workType: d.Service.WorkType ?? null, billed: money(d.Service.Billed ?? d.Billed), taxName: d.Service.TaxRateName ?? null })),
      expenses: data.filter((d) => d.Expenses).flatMap((d) => (d.Expenses.Expenses ?? []).map((e) => ({ description: e.Description ?? '', billed: money(e.Billed), taxName: e.TaxRateName ?? null }))),
      payments: (inv.Payments ?? []).map((p) => ({ reference: p.PaymentReference ?? null, type: p.PaymentType ?? null, date: p.PaymentDate?.slice(0, 10) ?? null, amount: money(p.Amount) })),
      odoo: odooDetails,
      odooError,
      unmappedTaskTypes,
    };
  });
}

const positiveInt = (value) => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : null);

// Checks the signed-in user may use companyId and returns it as a number.
async function allowedCompany(odoo, user, value) {
  const companyId = positiveInt(value);
  if (!companyId) throw badRequest('Choose an Odoo company');
  const { list } = await userCompanies(odoo, user);
  if (!list.some((c) => c.id === companyId)) {
    throw Object.assign(new Error('You are not allowed to invoice into that Odoo company'), { status: 403 });
  }
  return companyId;
}

// Customers usable from a company: shared ones (no company) and that company's own.
const partnerDomain = (companyId) => [['company_id', 'in', [companyId, false]], ['active', '=', true]];

// GET  /api/partners?companyId=N&q=text -> Odoo customers matching the search, best customers first.
// POST /api/partners { companyId, name } -> creates a new Odoo customer and returns it.
export async function handlePartners(req, res) {
  const user = authorized(req, res);
  if (!user) return;
  if (!['GET', 'POST'].includes(req.method)) return send(res, 405, { error: 'Method not allowed' });
  await respond(res, 'partners', async () => {
    const { odoo } = clients();
    if (req.method === 'GET') {
      const params = new URL(req.url, 'http://x').searchParams;
      const companyId = await allowedCompany(odoo, user, params.get('companyId'));
      const q = (params.get('q') || '').trim().slice(0, 100);
      const search = q ? ['|', ['name', 'ilike', q], ['email', 'ilike', q]] : [];
      const partners = await odoo.searchRead('res.partner', [...partnerDomain(companyId), ...search], ['id', 'display_name', 'email'], {
        limit: 30,
        order: 'customer_rank desc, name asc',
        context: { allowed_company_ids: [companyId] },
      });
      return { partners: partners.map((p) => ({ id: p.id, name: p.display_name, email: p.email || null })) };
    }
    // New customers are only made while sending an invoice, so the same rights apply.
    if (!mayInvoice(user)) throw Object.assign(new Error(NO_INVOICE_RIGHTS), { status: 403 });
    const body = await readJson(req).catch((err) => {
      throw badRequest(err.message);
    });
    const companyId = await allowedCompany(odoo, user, body.companyId);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) throw badRequest('Enter a name for the new customer');
    const id = await odoo.create('res.partner', { name, is_company: true, customer_rank: 1 }, { allowed_company_ids: [companyId] });
    console.log(`[app partners] ${user.login} created Odoo customer "${name}" (id ${id})`);
    return { id, name };
  });
}

// The income account of each invoice line, from its task type (Settings): { invoiceKey: [accountId | null per line] }.
// Every task type on the invoice must be mapped; a line with no task type keeps the journal's default account.
// The accounts are not chosen by the user: the Send window only shows them.
async function resolveAccounts(odoo, companyId, invoices) {
  const { mapping } = await companyMapping(odoo, companyId);
  const result = {};
  for (const suggestion of suggestAccounts(invoices, mapping)) {
    if (suggestion.unmapped.length) {
      throw badRequest(`${suggestion.number}: no income account is mapped for task type ${suggestion.unmapped.join(', ')}. An accounting manager can map it in GL Mapping.`);
    }
    result[suggestion.key] = suggestion.lineAccounts;
  }
  return result;
}

// The analytic account of each invoice, from its Karbon client's Portfolio and the company's Portfolio Mapping:
// [{ key, number, portfolio, accountId, account }]. accountId is null when the client has no Portfolio, or its Portfolio
// isn't mapped (or is mapped to an account the company can no longer use); such invoices are sent without one.
async function resolveAnalytics(karbon, odoo, companyId, invoices) {
  const clientKeys = [...new Set(invoices.map((inv) => inv.Client?.ClientKey).filter(Boolean))];
  const [fields, map, accounts] = await Promise.all([clientFields(karbon, clientKeys), readPortfolioMap(odoo), analyticAccounts(odoo, companyId)]);
  // A client Karbon couldn't be read for would silently lose its analytic account, so that stops the send instead.
  const failed = clientKeys.filter((key) => !fields[key]);
  if (failed.length) throw Object.assign(new Error(`Could not read the Portfolio of ${failed.length} client(s) from Karbon. Try again.`), { status: 502 });
  const mapping = map[String(companyId)] ?? {};
  const label = new Map(accounts.map((a) => [a.id, a.label]));
  return invoices.map((inv) => {
    const portfolio = fields[inv.Client?.ClientKey]?.portfolio || null;
    const id = portfolio ? mapping[portfolio] : null;
    const accountId = id && label.has(id) ? id : null;
    return { key: inv.InvoiceKey, number: inv.InvoiceNumber, portfolio, accountId, account: accountId ? label.get(accountId) : null };
  });
}

// POST /api/posting-preview { invoiceKeys, companyId } -> the income account each invoice would post to, for the Send window.
export async function handlePostingPreview(req, res) {
  const user = authorized(req, res);
  if (!user) return;
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
  await respond(res, 'posting-preview', async () => {
    const body = await readJson(req).catch((err) => {
      throw badRequest(err.message);
    });
    const keys = [...new Set((Array.isArray(body.invoiceKeys) ? body.invoiceKeys : []).filter((k) => typeof k === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(k)))];
    if (!keys.length) throw badRequest('invoiceKeys is required');
    if (keys.length > MAX_COMBINED) throw badRequest(`At most ${MAX_COMBINED} invoices at a time`);
    const { karbon, odoo, config } = clients();
    const companyId = await allowedCompany(odoo, user, body.companyId);
    const invoices = [];
    for (let i = 0; i < keys.length; i += 5) invoices.push(...(await Promise.all(keys.slice(i, i + 5).map((k) => karbon.getInvoiceDetails(k)))));
    const [{ mapping, accounts }, defaultAccount, analytics] = await Promise.all([
      companyMapping(odoo, companyId),
      defaultIncomeAccount(odoo, companyId, config.odoo.journalId),
      resolveAnalytics(karbon, odoo, companyId, invoices),
    ]);
    const label = new Map(accounts.map((a) => [a.id, a.label]));
    const rows = suggestAccounts(invoices, mapping).map(({ lineAccounts, ...row }) => ({
      ...row,
      groups: row.groups.map((g) => ({ ...g, account: g.accountId ? label.get(g.accountId) : null })),
    }));
    return {
      defaultAccount,
      unmappedTaskTypes: [...new Set(rows.flatMap((row) => row.unmapped))].sort(),
      invoices: rows,
      analytics,
      unmappedPortfolios: [...new Set(analytics.filter((a) => a.portfolio && !a.accountId).map((a) => a.portfolio))].sort(),
    };
  });
}

// GET  /api/settings?companyId=N -> Karbon task types, the company's income accounts and the current mapping.
// POST /api/settings { companyId, mapping: { taskType: accountId } } -> saves that company's mapping.
// Only Odoo accounting managers and administrators, checked on every call.
export async function handleSettings(req, res) {
  const user = authorized(req, res);
  if (!user) return;
  if (!['GET', 'POST'].includes(req.method)) return send(res, 405, { error: 'Method not allowed' });
  await respond(res, 'settings', async () => {
    const { karbon, odoo, config } = clients();
    if (!(await canConfigure(odoo, user.uid))) throw Object.assign(new Error('Only Odoo accounting managers can change these settings'), { status: 403 });
    if (req.method === 'GET') {
      const companyId = await allowedCompany(odoo, user, new URL(req.url, 'http://x').searchParams.get('companyId'));
      const [recent, accounts, defaultAccount, map] = await Promise.all([
        karbon.listTaskTypes(),
        incomeAccounts(odoo, companyId),
        defaultIncomeAccount(odoo, companyId, config.odoo.journalId),
        readAccountMap(odoo),
      ]);
      const mapping = map[String(companyId)] ?? {};
      // Task types already mapped stay listed even when no recent time entry used them.
      const taskTypes = [...new Set([...recent, ...Object.keys(mapping)])].sort((a, b) => a.localeCompare(b));
      return { companyId, taskTypes, accounts, defaultAccount, mapping };
    }
    const body = await readJson(req).catch((err) => {
      throw badRequest(err.message);
    });
    const companyId = await allowedCompany(odoo, user, body.companyId);
    const allowed = new Set((await incomeAccounts(odoo, companyId)).map((a) => a.id));
    const mapping = {};
    for (const [taskType, accountId] of Object.entries(body.mapping && typeof body.mapping === 'object' ? body.mapping : {})) {
      if (accountId === null || accountId === 0 || accountId === '') continue;
      const id = positiveInt(accountId);
      if (!allowed.has(id)) throw badRequest(`The account chosen for "${taskType}" can't be used in this company`);
      mapping[String(taskType).slice(0, 200)] = id;
    }
    await writeCompanyAccountMap(odoo, companyId, mapping);
    console.log(`[app settings] ${user.login} saved ${Object.keys(mapping).length} income account mapping(s) for company ${companyId}`);
    return { ok: true, saved: Object.keys(mapping).length };
  });
}

// GET  /api/portfolio-settings?companyId=N -> Karbon Portfolio options, the company's analytic accounts and the mapping.
// POST /api/portfolio-settings { companyId, mapping: { portfolio: analyticAccountId } } -> saves that company's mapping.
// Only Odoo accounting managers and administrators, checked on every call.
export async function handlePortfolioSettings(req, res) {
  const user = authorized(req, res);
  if (!user) return;
  if (!['GET', 'POST'].includes(req.method)) return send(res, 405, { error: 'Method not allowed' });
  await respond(res, 'portfolio-settings', async () => {
    const { karbon, odoo } = clients();
    if (!(await canConfigure(odoo, user.uid))) throw Object.assign(new Error('Only Odoo accounting managers can change these settings'), { status: 403 });
    if (req.method === 'GET') {
      const companyId = await allowedCompany(odoo, user, new URL(req.url, 'http://x').searchParams.get('companyId'));
      const [options, accounts, map] = await Promise.all([karbon.listCustomFieldOptions('Portfolio'), analyticAccounts(odoo, companyId), readPortfolioMap(odoo)]);
      if (!options) throw badRequest('Karbon has no custom field named "Portfolio"');
      const mapping = map[String(companyId)] ?? {};
      // Portfolios already mapped stay listed even if the option was later removed in Karbon.
      const portfolios = [...new Set([...options, ...Object.keys(mapping)])].sort((a, b) => a.localeCompare(b));
      return { companyId, portfolios, accounts, mapping };
    }
    const body = await readJson(req).catch((err) => {
      throw badRequest(err.message);
    });
    const companyId = await allowedCompany(odoo, user, body.companyId);
    const allowed = new Set((await analyticAccounts(odoo, companyId)).map((a) => a.id));
    const mapping = {};
    for (const [portfolio, accountId] of Object.entries(body.mapping && typeof body.mapping === 'object' ? body.mapping : {})) {
      if (accountId === null || accountId === 0 || accountId === '') continue;
      const id = positiveInt(accountId);
      if (!allowed.has(id)) throw badRequest(`The analytic account chosen for "${portfolio}" can't be used in this company`);
      mapping[String(portfolio).slice(0, 200)] = id;
    }
    await writeCompanyPortfolioMap(odoo, companyId, mapping);
    console.log(`[app portfolio-settings] ${user.login} saved ${Object.keys(mapping).length} portfolio mapping(s) for company ${companyId}`);
    return { ok: true, saved: Object.keys(mapping).length };
  });
}

// POST /api/push { invoiceKeys, companyId, partnerId? } -> creates one Odoo invoice in the chosen company from those
// Karbon invoices (one key, or several to combine), for the chosen Odoo customer, or the one matching the Karbon client
// name when no partnerId is given. { invoiceKey } is accepted for a single invoice.
// The page sends invoices one at a time so each request stays short and progress shows per row.
export async function handlePush(req, res) {
  const user = authorized(req, res);
  if (!user) return;
  if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
  await respond(res, 'push', async () => {
    if (!mayInvoice(user)) throw Object.assign(new Error(NO_INVOICE_RIGHTS), { status: 403 });
    const body = await readJson(req).catch((err) => {
      throw badRequest(err.message);
    });
    const rawKeys = Array.isArray(body.invoiceKeys) ? body.invoiceKeys : [body.invoiceKey];
    const invoiceKeys = [...new Set(rawKeys.filter((key) => typeof key === 'string' && key.trim()).map((key) => key.trim()))];
    if (!invoiceKeys.length) throw badRequest('invoiceKeys is required');
    if (invoiceKeys.length > MAX_COMBINED) throw badRequest(`At most ${MAX_COMBINED} invoices can be combined into one`);

    const { karbon, odoo, config } = clients();
    const companyId = await allowedCompany(odoo, user, body.companyId);
    let partnerId;
    if (body.partnerId != null) {
      partnerId = positiveInt(body.partnerId);
      const [partner] = partnerId
        ? await odoo.searchRead('res.partner', [['id', '=', partnerId], ...partnerDomain(companyId)], ['id'], {
            context: { allowed_company_ids: [companyId] },
          })
        : [];
      if (!partner) throw badRequest('That Odoo customer cannot be invoiced from this company');
    }
    const log = (message) => console.log(`[app push ${invoiceKeys.join(',')} by ${user.login}] ${message}`);
    const invoices = [];
    for (const key of invoiceKeys) {
      const invoice = await karbon.getInvoiceDetails(key);
      if (invoice.InvoiceStatus !== 'Approved') {
        throw badRequest(`Invoice ${invoice.InvoiceNumber} is ${invoice.InvoiceStatus} in Karbon, only approved invoices are sent`);
      }
      invoices.push(invoice);
    }
    const [accountsByKey, analytics] = await Promise.all([resolveAccounts(odoo, companyId, invoices), resolveAnalytics(karbon, odoo, companyId, invoices)]);
    const analyticByKey = Object.fromEntries(analytics.filter((a) => a.accountId).map((a) => [a.key, a.accountId]));
    for (const a of analytics) log(a.accountId ? `${a.number}: portfolio "${a.portfolio}" -> analytic account ${a.account}` : `${a.number}: no analytic account (${a.portfolio ? `portfolio "${a.portfolio}" not mapped` : 'client has no portfolio'})`);
    const result = await createOdooInvoice({ invoices, karbon, odoo, config, companyId, partnerId, accountsByKey, analyticByKey, log });
    // Fresh Odoo details for every invoice sent, so the rows show the Odoo invoice, client and amount straight away.
    const existing = await findExisting(odoo, invoices);
    const odooByKey = Object.fromEntries(invoices.map((invoice) => [invoice.InvoiceKey, odooInfo(existing.get(invoiceRef(invoice)))]));
    const first = odooByKey[invoices[0].InvoiceKey];
    return {
      status: result.status,
      id: result.id ?? null,
      name: first?.name ?? null,
      partnerName: first?.partner ?? null,
      companyName: result.companyName ?? null,
      odoo: odooByKey,
    };
  });
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// GET / -> the picker page. All data is loaded by the page from the JSON endpoints above.
export async function handleApp(req, res) {
  const user = authorized(req, res, { page: true });
  if (!user) return;
  // Checked on every page load, so sessions from before a rights change (or before Settings existed) still get it.
  const allowed = await canConfigure(clients().odoo, user.uid).catch((err) => {
    console.error(`[app] settings rights check failed: ${err.message}`);
    return false;
  });
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(PAGE.replace('__VERSION__', () => escapeHtml(versionLabel)).replace('__USER__', () => escapeHtml(user.name)).replace('__CAN_CONFIGURE__', () => (allowed ? 'true' : 'false')).replace('__CAN_INVOICE__', () => (mayInvoice(user) ? 'true' : 'false')).replace('__NO_INVOICE_RIGHTS__', () => escapeHtml(NO_INVOICE_RIGHTS)));
}

// GET /login -> the sign-in page, or straight to the picker when already signed in.
export function handleLoginPage(req, res) {
  if (readSession(req)) {
    res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
    return res.end();
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(LOGIN_PAGE.replace('__DB__', escapeHtml(process.env.ODOO_DB || '')));
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${APP_NAME}</title>
${BRAND_HEAD}
<style>${BRAND_CSS}
  header { position: sticky; top: 0; z-index: 2; background: var(--surface); border-bottom: 3px solid var(--accent); box-shadow: 0 2px 10px rgba(81, 55, 41, 0.08); }
  .wrap { max-width: 1440px; margin: 0 auto; padding: 0 16px; }
  .bar { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; padding: 12px 0; }
  .brand { margin-right: auto; }
  label { color: var(--muted); }
  select, input[type=search], button { font: inherit; color: var(--fg); background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 7px 12px; }
  button:not(:disabled):hover { border-color: var(--wood); }
  input[type=search] { min-width: 220px; }
  button { cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); font-weight: 500; padding: 7px 16px; }
  button.primary:not(:disabled):hover { background: var(--accent-hover); border-color: var(--accent-hover); }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  .status { padding: 0 0 12px; color: var(--muted); min-height: 1.45em; display: flex; align-items: center; gap: 8px; }
  .spinner { width: 16px; height: 16px; flex: none; border: 2px solid var(--line); border-top-color: var(--accent); border-radius: 50%; animation: spin 0.8s linear infinite; }
  .spinner.big { width: 28px; height: 28px; border-width: 3px; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 2.4s; } }
  .loading-row td { padding: 48px 10px; text-align: center; color: var(--muted); }
  .loading-row .inner { display: inline-flex; flex-direction: column; align-items: center; gap: 12px; }
  .table-wrap.reloading { opacity: 0.45; pointer-events: none; transition: opacity 0.15s; }
  #more:not([hidden]) { display: inline-flex; align-items: center; gap: 8px; }
  .status.error { color: var(--bad); }
  /* The table scrolls inside its own box, sized to the screen under the sticky header, so its column headers stay frozen. */
  .table-wrap { overflow: auto; max-height: calc(100vh - var(--header-h, 0px) - 36px); min-height: 240px; margin: 20px 0 16px; background: var(--surface); border: 1px solid var(--line); border-radius: 12px; }
  table { width: 100%; border-collapse: collapse; }
  tbody tr:last-child td { border-bottom: 0; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  th { position: sticky; top: 0; z-index: 1; background: var(--panel); box-shadow: inset 0 -1px 0 var(--line); font-weight: 500; color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; }
  th .sort { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; font: inherit; color: inherit; letter-spacing: inherit; text-transform: inherit; border-radius: 4px; }
  th .sort:hover { color: var(--fg); }
  th .sort:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
  th .sort::after { content: '↕'; font-size: 11px; opacity: 0.35; }
  th[aria-sort] .sort { color: var(--accent); }
  th[aria-sort="ascending"] .sort::after { content: '▲'; opacity: 1; font-size: 9px; }
  th[aria-sort="descending"] .sort::after { content: '▼'; opacity: 1; font-size: 9px; }
  td.client { white-space: normal; min-width: 200px; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; }
  tbody tr:hover { background: var(--row-hover); }
  tr.done { color: var(--muted); }
  .ok { color: var(--ok); } .warn { color: var(--warn); } .bad { color: var(--bad); white-space: normal; }
  a { color: var(--accent); }
  .more { text-align: center; padding-bottom: 24px; }
  .user-menu { position: relative; }
  .user-btn { display: inline-flex; align-items: center; gap: 8px; border-radius: 999px; padding: 4px 12px 4px 4px; }
  .user-btn .name { font-weight: 500; }
  .user-btn .caret { color: var(--muted); font-size: 11px; }
  .avatar { width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center; background: var(--wood); color: #fff; font-size: 12px; font-weight: 700; }
  .menu { position: absolute; right: 0; top: calc(100% + 6px); min-width: 190px; padding: 6px; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; box-shadow: 0 10px 28px rgba(43, 33, 27, 0.16); z-index: 5; }
  .menu[hidden] { display: none; }
  .menu button { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 8px 10px; border-radius: 6px; }
  .menu button[hidden] { display: none; }
  .menu button:hover, .menu button:focus-visible { background: var(--row-hover); }
  .company-pick { display: flex; flex-direction: column; gap: 5px; margin: 0 0 14px; }
  .company-pick label, .settings-company label { font-size: 12px; font-weight: 500; color: var(--muted); }
  .company-pick select, .settings-company select { font: inherit; height: 38px; color: var(--fg); background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 0 10px; }
  .settings-company { display: flex; align-items: center; gap: 8px; margin: 4px 0 0; }
  button.link { border: 0; background: none; padding: 0; color: var(--accent); }
  footer { color: var(--muted); font-size: 12px; padding: 0 0 24px; display: flex; flex-wrap: wrap; gap: 4px 12px; justify-content: space-between; }
  dialog { width: min(560px, calc(100vw - 32px)); max-height: calc(100vh - 32px); padding: 0; border: 1px solid var(--line); border-radius: 14px; background: var(--surface); color: var(--fg); box-shadow: 0 20px 50px rgba(43, 33, 27, 0.25); }
  dialog::backdrop { background: rgba(43, 33, 27, 0.5); }
  dialog form { display: flex; flex-direction: column; max-height: calc(100vh - 34px); }
  .dlg-head, .dlg-foot { padding: 16px 20px; }
  .dlg-head { border-bottom: 1px solid var(--line); }
  .dlg-head h2 { font-family: var(--font-brand); font-weight: 800; font-size: 1.5rem; line-height: 1.1; color: var(--accent); margin: 0 0 4px; }
  .dlg-head p { margin: 0; color: var(--muted); }
  .dlg-body { padding: 16px 20px; overflow-y: auto; }
  .dlg-foot { border-top: 1px solid var(--line); display: flex; gap: 8px; justify-content: flex-end; align-items: center; }
  .dlg-foot .error { color: var(--bad); margin-right: auto; }
  .option { display: flex; gap: 8px; align-items: flex-start; color: var(--fg); padding: 8px 0; cursor: pointer; }
  .option small { display: block; color: var(--muted); }
  .sub { margin: 4px 0 8px 26px; }
  .sub[hidden], .group[hidden] { display: none; }
  .group { margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--line); }
  .sub > input { width: 100%; font: inherit; color: var(--fg); background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 7px 12px; }
  .partners { margin-top: 6px; border: 1px solid var(--line); border-radius: 8px; max-height: 220px; overflow-y: auto; }
  .partners label { display: flex; gap: 8px; align-items: baseline; padding: 6px 10px; color: var(--fg); cursor: pointer; border-bottom: 1px solid var(--line); }
  .partners label:last-child { border-bottom: 0; }
  .partners input { flex: none; margin: 0; }
  .partners label:hover { background: var(--row-hover); }
  .partners small { color: var(--muted); }
  .partners .empty { padding: 8px 10px; color: var(--muted); }
  input[type=checkbox], input[type=radio] { accent-color: var(--accent); }
  .filters { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)) auto; gap: 12px 16px; align-items: end; padding: 2px 0 4px; }
  .field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
  .field > label, .field-label { font-size: 12px; font-weight: 500; color: var(--muted); letter-spacing: 0.02em; }
  .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .field input { width: 100%; min-width: 0; height: 38px; font: inherit; color: var(--fg); background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 0 10px; }
  .field input:focus { border-color: var(--wood); }
  .field-action button { height: 38px; white-space: nowrap; }
  .options .spacer { flex: 1; }
  @media (max-width: 1100px) { .filters { grid-template-columns: repeat(2, minmax(0, 1fr)); } .field-action { justify-self: start; } }
  @media (max-width: 640px) { .filters { grid-template-columns: minmax(0, 1fr); } }
  .match-info { color: var(--muted); padding: 0 0 12px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .match-info[hidden] { display: none; }
  .match-info .link { text-decoration: underline; font-weight: 500; }
  :root { --diff: #fbefd9; }
  @media (prefers-color-scheme: dark) { :root { --diff: #3a2c14; } }
  tr.diff td { background: var(--diff); }
  tr.diff td:first-child { box-shadow: inset 4px 0 0 var(--warn); }
  tbody tr.diff:hover td { background: var(--diff); }
  td.odoo-client { white-space: normal; min-width: 150px; }
  td.cf { white-space: normal; min-width: 90px; }
  td.cf .cf-spinner { display: inline-block; width: 13px; height: 13px; border-width: 2px; vertical-align: middle; }
  table.mini select { width: 100%; min-width: 0; font: inherit; color: var(--fg); background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 5px 8px; }
  table.mini tr.needs-choice td { background: var(--diff); }
  .settings-tools { display: flex; gap: 12px; align-items: center; margin-bottom: 10px; }
  .settings-tools input { flex: 1; font: inherit; color: var(--fg); background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 7px 10px; }
  .account-list { margin-top: 8px; }
  .combo { position: relative; }
  .combo::after { content: '▾'; position: absolute; right: 10px; top: 50%; transform: translateY(-50%); color: var(--muted); font-size: 11px; pointer-events: none; }
  .combo-input { width: 100%; min-width: 0; font: inherit; color: var(--fg); background: var(--surface); border: 1px solid var(--line); border-radius: 6px; padding: 5px 28px 5px 8px; }
  .combo-input:focus { border-color: var(--wood); }
  .combo-list { position: absolute; left: 0; right: 0; top: calc(100% + 2px); max-height: 240px; overflow-y: auto; margin: 0; padding: 4px; list-style: none; background: var(--surface); border: 1px solid var(--line); border-radius: 8px; box-shadow: 0 10px 28px rgba(43, 33, 27, 0.16); z-index: 10; }
  .combo-list[hidden] { display: none; }
  .combo-list li { padding: 6px 8px; border-radius: 5px; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .combo-list li.active { background: var(--row-hover); }
  .combo-list li[aria-selected="true"] { color: var(--accent); font-weight: 500; }
  .combo-list li.combo-empty { color: var(--muted); cursor: default; }
  .dlg-warning { background: var(--diff); border-left: 4px solid var(--warn); border-radius: 8px; padding: 10px 14px; margin: 0 0 14px; }
  .dlg-warning[hidden] { display: none; }
  .dlg-warning strong { color: var(--fg); }
  .dlg-warning .link { margin-left: 4px; text-decoration: underline; font-weight: 500; }
  .not-mapped { color: var(--bad); font-weight: 500; }
  tr.highlight td { background: var(--diff); }
  th.actions, td.actions { width: 1%; text-align: center; padding-left: 4px; padding-right: 10px; }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .eye { display: inline-grid; place-items: center; width: 26px; height: 26px; padding: 0; border-radius: 6px; color: var(--wood); background: transparent; border: 1px solid transparent; }
  .eye:hover, .eye:focus-visible { border-color: var(--line); background: var(--surface); color: var(--accent); }
  dialog.detail { width: min(1040px, calc(100vw - 32px)); }
  .detail-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
  .icon-btn { width: 32px; height: 32px; padding: 0; font-size: 20px; line-height: 1; border-radius: 8px; }
  .detail-loading { display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 48px 0; color: var(--muted); }
  .detail h3 { font-family: var(--font-brand); font-weight: 800; font-size: 1.15rem; color: var(--accent); margin: 22px 0 8px; }
  .detail h3:first-child { margin-top: 0; }
  .kv { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px 18px; }
  .kv div { min-width: 0; }
  .kv dt { font-size: 12px; color: var(--muted); font-weight: 500; }
  .kv dd { margin: 2px 0 0; overflow-wrap: anywhere; }
  .kv .wide { grid-column: span 2; }
  .odoo-box { border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; background: var(--panel); }
  .odoo-box.diff { background: var(--diff); box-shadow: inset 4px 0 0 var(--warn); }
  table.mini { width: 100%; border-collapse: collapse; border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
  table.mini th { position: static; }
  table.mini td.nowrap { white-space: nowrap; }
  table.mini td, table.mini th { padding: 7px 10px; white-space: normal; }
  table.mini tfoot td { font-weight: 500; background: var(--panel); }
  .work-card { border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; }
  .work-title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; }
  .work-title strong { font-size: 1.02rem; }
  .chip { display: inline-block; font-size: 12px; padding: 2px 8px; border-radius: 999px; background: var(--panel); border: 1px solid var(--line); color: var(--fg); }
  .chip b { font-weight: 500; color: var(--muted); }
  .detail .muted, .account-list .muted { color: var(--muted); font-size: 12px; }
  .account-list .muted { display: flex; align-items: center; gap: 8px; margin: 4px 0; }
  @media (max-width: 760px) { .kv { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  td.client { min-width: 170px; }
  th, td { padding-left: 8px; padding-right: 8px; }
  .cell-sub { display: block; font-size: 12px; color: var(--muted); }
  @media (max-width: 640px) { .brand { width: 100%; } input[type=search] { min-width: 0; flex: 1; } }
  .snackbar { display: flex; align-items: center; justify-content: center; gap: 10px; padding: 10px 16px; background: var(--bad); color: #fff; font-weight: 500; text-align: center; }
  .snackbar[hidden] { display: none; }
  .snackbar-icon { flex: none; display: grid; place-items: center; width: 20px; height: 20px; border-radius: 50%; background: #fff; color: var(--bad); font-size: 13px; font-weight: 700; }
</style>
</head>
<body>
<header>
  <div id="noRights" class="snackbar" role="alert" hidden>
    <span class="snackbar-icon" aria-hidden="true">!</span>
    <span>__NO_INVOICE_RIGHTS__. You can browse invoices, but sending to Odoo is turned off. Ask your Odoo administrator for invoicing rights, then sign in again.</span>
  </div>
  <div class="wrap">
    <div class="bar">
      <a class="brand" href="/">${LOGO_SVG}<span><span class="brand-name">${APP_NAME}</span><span class="brand-tag">${TAGLINE}</span></span></a>
      <button id="send" class="primary" disabled>Send to Odoo</button>
      <div class="user-menu">
        <button id="userBtn" class="user-btn" type="button" aria-haspopup="menu" aria-expanded="false" aria-controls="userMenu">
          <span class="avatar" id="userInitials" aria-hidden="true"></span><span class="name" id="userName">__USER__</span><span class="caret" aria-hidden="true">▾</span>
        </button>
        <div id="userMenu" class="menu" role="menu" hidden>
          <button id="settingsBtn" type="button" role="menuitem" hidden>GL Mapping</button>
          <button id="portfolioBtn" type="button" role="menuitem" hidden>Portfolio Mapping</button>
          <button id="logout" type="button" role="menuitem">Sign out</button>
        </div>
      </div>
    </div>
    <div class="filters">
      <div class="field">
        <label for="search">Client or invoice no.</label>
        <input id="search" type="search" placeholder="Search">
      </div>
      <div class="field">
        <span class="field-label" id="dateLabel">Invoice date</span>
        <div class="pair" role="group" aria-labelledby="dateLabel">
          <input id="dateFrom" type="date" aria-label="Invoice date from">
          <input id="dateTo" type="date" aria-label="Invoice date to">
        </div>
      </div>
      <div class="field">
        <span class="field-label" id="dueLabel">Due date</span>
        <div class="pair" role="group" aria-labelledby="dueLabel">
          <input id="dueFrom" type="date" aria-label="Due date from">
          <input id="dueTo" type="date" aria-label="Due date to">
        </div>
      </div>
      <div class="field">
        <span class="field-label" id="amountLabel">Karbon amount</span>
        <div class="pair" role="group" aria-labelledby="amountLabel">
          <input id="amountMin" type="number" min="0" step="0.01" placeholder="Min" aria-label="Karbon amount from">
          <input id="amountMax" type="number" min="0" step="0.01" placeholder="Max" aria-label="Karbon amount to">
        </div>
      </div>
      <div class="field field-action">
        <button id="clearFilters">Clear filters</button>
      </div>
    </div>
    <div class="bar options">
      <label><input id="hideSent" type="checkbox" checked> Hide invoices already in Odoo</label>
      <label><input id="diffOnly" type="checkbox"> Only amount differences</label>
      <span class="spacer"></span>
      <button id="reload">Reload</button>
      <button id="export">Export to Excel</button>
    </div>
    <div id="status" class="status" role="status" aria-live="polite"><span class="spinner"></span><span>Loading approved invoices from Karbon…</span></div>
    <div id="matchInfo" class="match-info" hidden></div>
  </div>
</header>
<main class="wrap">
  <div id="table" class="table-wrap">
    <table>
      <thead><tr>
        <th><input id="all" type="checkbox" aria-label="Select all shown"></th>
        <th data-sort="number"><button class="sort" type="button">Invoice</button></th>
        <th data-sort="date"><button class="sort" type="button">Date</button></th>
        <th data-sort="due"><button class="sort" type="button">Due</button></th>
        <th data-sort="client"><button class="sort" type="button">Client</button></th>
        <th data-sort="company"><button class="sort" type="button">Company</button></th>
        <th data-sort="portfolio"><button class="sort" type="button">Portfolio</button></th>
        <th data-sort="karbonAmount" class="num"><button class="sort" type="button">Karbon amount</button></th>
        <th data-sort="odooAmount" class="num"><button class="sort" type="button">Odoo amount</button></th>
        <th data-sort="odooInvoice"><button class="sort" type="button">Odoo invoice</button></th>
        <th data-sort="odooClient"><button class="sort" type="button">Odoo client</button></th>
        <th class="actions"><span class="sr-only">Details</span></th>
      </tr></thead>
      <tbody id="rows"><tr class="loading-row"><td colspan="12"><span class="inner"><span class="spinner big"></span>Loading approved invoices from Karbon…</span></td></tr></tbody>
    </table>
  </div>
  <div class="more"><button id="more" hidden>Load more</button></div>
  <footer><span>Approved Karbon invoices, newest first</span><span>${APP_NAME} __VERSION__ · Teakwood Global Services</span></footer>
</main>
<dialog id="settingsDialog" class="detail" aria-labelledby="settingsTitle">
  <form id="settingsForm" method="dialog">
    <div class="dlg-head detail-head">
      <div><h2 id="settingsTitle">Income accounts by task type</h2><p class="settings-company"><label for="settingsCompany">Odoo company</label><select id="settingsCompany"></select></p></div>
      <button type="button" id="settingsClose" class="icon-btn" aria-label="Close">×</button>
    </div>
    <div class="dlg-body" id="settingsBody"></div>
    <div class="dlg-foot">
      <span id="settingsError" class="error" role="alert"></span>
      <button type="button" id="settingsCancel">Cancel</button>
      <button type="submit" id="settingsSave" class="primary">Save</button>
    </div>
  </form>
</dialog>
<dialog id="portfolioDialog" class="detail" aria-labelledby="portfolioTitle">
  <form id="portfolioForm" method="dialog">
    <div class="dlg-head detail-head">
      <div><h2 id="portfolioTitle">Analytic accounts by portfolio</h2><p class="settings-company"><label for="portfolioCompany">Odoo company</label><select id="portfolioCompany"></select></p></div>
      <button type="button" id="portfolioClose" class="icon-btn" aria-label="Close">×</button>
    </div>
    <div class="dlg-body" id="portfolioBody"></div>
    <div class="dlg-foot">
      <span id="portfolioError" class="error" role="alert"></span>
      <button type="button" id="portfolioCancel">Cancel</button>
      <button type="submit" id="portfolioSave" class="primary">Save</button>
    </div>
  </form>
</dialog>
<dialog id="detailDialog" class="detail" aria-labelledby="detailTitle">
  <div class="dlg-head detail-head">
    <div><h2 id="detailTitle">Invoice</h2><p id="detailSub"></p></div>
    <button type="button" id="detailClose" class="icon-btn" aria-label="Close">×</button>
  </div>
  <div class="dlg-body" id="detailBody"></div>
  <div class="dlg-foot"><button type="button" id="detailClose2">Close</button></div>
</dialog>
<dialog id="sendDialog" aria-labelledby="dlgTitle">
  <form id="sendForm" method="dialog">
    <div class="dlg-head">
      <h2 id="dlgTitle">Send invoices</h2>
      <p id="dlgSummary"></p>
    </div>
    <div class="dlg-body">
      <div class="company-pick">
        <label for="company">Post to Odoo company</label>
        <select id="company"><option value="">Loading…</option></select>
      </div>
      <div id="dlgWarning" class="dlg-warning" role="alert" hidden></div>
      <strong>Odoo customer</strong>
      <label class="option"><input type="radio" name="mode" value="match" checked>
        <span>Match each invoice's Karbon client<small>Uses the Odoo customer with the same name, and creates it if missing.</small></span></label>
      <label class="option"><input type="radio" name="mode" value="existing">
        <span>Send all to an existing Odoo customer</span></label>
      <div id="existingBox" class="sub" hidden>
        <input id="partnerSearch" type="search" placeholder="Search Odoo customers by name or email" autocomplete="off">
        <div id="partnerList" class="partners"></div>
      </div>
      <label class="option"><input type="radio" name="mode" value="new">
        <span>Create a new Odoo customer and send all to it</span></label>
      <div id="newBox" class="sub" hidden>
        <input id="newName" placeholder="Customer name" autocomplete="off">
      </div>
      <div id="splitBox" class="group">
        <strong>Odoo invoices</strong>
        <label class="option"><input type="radio" name="split" value="separate" checked>
          <span>One Odoo invoice per Karbon invoice</span></label>
        <label class="option"><input type="radio" name="split" value="combine">
          <span>Combine into one Odoo invoice<small>Each Karbon invoice becomes a section, followed by its lines. Needs one customer and one currency.</small></span></label>
      </div>
      <div class="group">
        <strong>Income account</strong>
        <small class="muted">Set by each line's Karbon task type (GL Mapping).</small>
        <div id="accountList" class="account-list"></div>
      </div>
      <div class="group">
        <strong>Analytic account</strong>
        <small class="muted">Set by the Karbon client's Portfolio (Portfolio Mapping), on every line of the invoice.</small>
        <div id="analyticList" class="account-list"></div>
      </div>
    </div>
    <div class="dlg-foot">
      <span id="dlgError" class="error" role="alert"></span>
      <button type="button" id="dlgCancel">Cancel</button>
      <button type="submit" id="dlgSend" class="primary">Send</button>
    </div>
  </form>
</dialog>
<script>
const $ = (id) => document.getElementById(id);
const state = { invoices: [], selected: new Set(), results: new Map(), skip: 0, total: null, hasMore: false, odooUrl: '', busy: false, loading: null, loadingAll: false, sort: null, clientFields: new Map() };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = (n, cur) => { try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur || 'USD' }).format(n); } catch { return (cur + ' ' + n).trim(); } };
const odooLink = (id, text) => state.odooUrl ? '<a href="' + esc(state.odooUrl) + '/web#id=' + id + '&model=account.move&view_type=form" target="_blank" rel="noopener">' + esc(text) + '</a>' : esc(text);

// Keeps --header-h equal to the sticky header's height (it grows when the filters wrap or a status line shows).
new ResizeObserver(([entry]) => document.documentElement.style.setProperty('--header-h', entry.target.offsetHeight + 'px')).observe(document.querySelector('header'));

async function api(path, options) {
  const res = await fetch(path, options);
  if (res.status === 401) { location.href = '/login'; throw new Error('Signed out'); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || res.status + ' ' + res.statusText);
  return body;
}

// spinner: true shows a loader next to the text while something is in progress.
function setStatus(text, isError, spinner) {
  $('status').innerHTML = (spinner ? '<span class="spinner"></span>' : '') + '<span>' + esc(text) + '</span>';
  $('status').className = 'status' + (isError ? ' error' : '');
}

const inOdoo = (inv) => inv.odoo || ['created', 'exists'].includes(state.results.get(inv.key)?.status);

// The Odoo amount no longer matches Karbon, e.g. the invoice was changed in Karbon after it was sent.
const amountDiffers = (inv) => Boolean(inv.odoo && inv.odoo.amount != null &&
  ((inv.odoo.currency && inv.currency && inv.odoo.currency !== inv.currency) || Math.abs(inv.odoo.amount - inv.total) >= 0.005));

function filters() {
  const num = (id) => ($(id).value === '' ? null : Number($(id).value));
  return {
    q: $('search').value.trim().toLowerCase(),
    dateFrom: $('dateFrom').value, dateTo: $('dateTo').value,
    dueFrom: $('dueFrom').value, dueTo: $('dueTo').value,
    amountMin: num('amountMin'), amountMax: num('amountMax'),
    diffOnly: $('diffOnly').checked,
  };
}
const filtersActive = (f) => Boolean(f.q || f.dateFrom || f.dateTo || f.dueFrom || f.dueTo || f.amountMin != null || f.amountMax != null || f.diffOnly);

// Company and Portfolio (Karbon custom fields on the client). Fetched in the background after the list loads, only
// for clients not fetched yet; refresh re-reads them (Reload), so edits made in Karbon show up.
const clientFieldOf = (inv, field) => state.clientFields.get(inv.clientKey)?.[field] ?? '';

function clientFieldCell(inv, field) {
  if (!inv.clientKey) return '';
  const entry = state.clientFields.get(inv.clientKey);
  if (entry === undefined || entry === 'loading') return '<span class="spinner cf-spinner" role="status" aria-label="Loading from Karbon" title="Loading from Karbon"></span>';
  return esc(entry ? entry[field] : '');
}

let clientFieldsRun = 0;
async function loadClientFields({ refresh = false } = {}) {
  const run = ++clientFieldsRun;
  const keys = [...new Set(state.invoices.map((inv) => inv.clientKey).filter(Boolean))].filter((k) => refresh || !state.clientFields.has(k));
  for (const key of keys) state.clientFields.set(key, 'loading');
  render();
  // Every loaded client at once: small batches, 4 requests in flight (the server makes 8 Karbon calls per request).
  const batches = [];
  for (let i = 0; i < keys.length; i += 25) batches.push(keys.slice(i, i + 25));
  const worker = async () => {
    for (let batch; (batch = batches.shift());) {
      try {
        const { fields } = await api('api/client-fields', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ clientKeys: batch, refresh }) });
        for (const key of batch) state.clientFields.set(key, fields[key] || null);
      } catch (err) {
        for (const key of batch) state.clientFields.set(key, null);
        console.error('Could not load Company/Portfolio: ' + err.message);
      }
      if (run !== clientFieldsRun) return;
      render();
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
}

// What each sortable column sorts by. Missing values (e.g. no Odoo invoice yet) always go last.
const SORT_VALUES = {
  number: (inv) => inv.number,
  date: (inv) => inv.date,
  due: (inv) => inv.dueDate,
  client: (inv) => inv.client,
  company: (inv) => clientFieldOf(inv, 'company'),
  portfolio: (inv) => clientFieldOf(inv, 'portfolio'),
  karbonAmount: (inv) => inv.total,
  odooAmount: (inv) => inv.odoo?.amount,
  odooInvoice: (inv) => (inv.odoo ? inv.odoo.name || 'Draft #' + inv.odoo.id : null),
  odooClient: (inv) => inv.odoo?.partner,
};

function sortRows(rows) {
  if (!state.sort) return rows;
  const value = SORT_VALUES[state.sort.key];
  const dir = state.sort.dir === 'desc' ? -1 : 1;
  const order = new Map(state.invoices.map((inv, i) => [inv, i]));
  return [...rows].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    const xMissing = x === null || x === undefined || x === '';
    const yMissing = y === null || y === undefined || y === '';
    if (xMissing || yMissing) return xMissing === yMissing ? order.get(a) - order.get(b) : xMissing ? 1 : -1;
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' });
    return c ? c * dir : order.get(a) - order.get(b);
  });
}

// First click sorts ascending, the next click on the same column descending, and so on.
function toggleSort(key) {
  state.sort = state.sort?.key === key && state.sort.dir === 'asc' ? { key, dir: 'desc' } : { key, dir: 'asc' };
  render();
}

function renderSortHeaders() {
  for (const th of document.querySelectorAll('th[data-sort]')) {
    if (state.sort?.key === th.dataset.sort) th.setAttribute('aria-sort', state.sort.dir === 'desc' ? 'descending' : 'ascending');
    else th.removeAttribute('aria-sort');
  }
}

function visible() {
  return sortRows(filtered());
}

function filtered() {
  const f = filters();
  return state.invoices.filter((inv) => {
    // "Only amount differences" shows invoices in Odoo, so it overrides "Hide invoices already in Odoo".
    if (f.diffOnly) { if (!amountDiffers(inv)) return false; }
    else if ($('hideSent').checked && inv.odoo && !state.results.has(inv.key)) return false;
    if (f.q && ![inv.number, inv.client, inv.odoo?.partner, clientFieldOf(inv, 'company'), clientFieldOf(inv, 'portfolio')].some((v) => String(v || '').toLowerCase().includes(f.q))) return false;
    if (f.dateFrom && !(inv.date >= f.dateFrom)) return false;
    if (f.dateTo && !(inv.date <= f.dateTo)) return false;
    if (f.dueFrom && !(inv.dueDate >= f.dueFrom)) return false;
    if (f.dueTo && !(inv.dueDate <= f.dueTo)) return false;
    if (f.amountMin != null && inv.total < f.amountMin) return false;
    if (f.amountMax != null && inv.total > f.amountMax) return false;
    return true;
  });
}

const CAN_CONFIGURE = __CAN_CONFIGURE__;
// Without invoicing rights the page is read-only: no selecting, no sending (the server refuses /api/push as well).
const CAN_INVOICE = __CAN_INVOICE__;
if (!CAN_INVOICE) {
  $('noRights').hidden = false;
  $('send').title = $('noRights').textContent.trim();
}
let comboSeq = 0;

// Turns a <select> into a searchable dropdown: type to filter, arrows to move, Enter to pick, Esc to close.
// The select stays in the page (hidden) and holds the value, so code reading select.value keeps working.
function makeSearchable(select) {
  const wrap = document.createElement('div');
  wrap.className = 'combo';
  const input = document.createElement('input');
  const list = document.createElement('ul');
  list.id = 'combo-' + (++comboSeq);
  list.className = 'combo-list';
  list.setAttribute('role', 'listbox');
  list.hidden = true;
  input.type = 'text';
  input.className = 'combo-input';
  input.placeholder = 'Type to search';
  input.autocomplete = 'off';
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  input.setAttribute('aria-controls', list.id);
  input.setAttribute('aria-label', select.getAttribute('aria-label') || '');
  select.hidden = true;
  select.tabIndex = -1;
  select.after(wrap);
  wrap.append(input, list);

  let items = [];
  let active = -1;
  const showValue = () => { input.value = select.selectedOptions[0] ? select.selectedOptions[0].textContent : ''; };
  const highlight = () => {
    list.querySelectorAll('[role=option]').forEach((li, i) => li.classList.toggle('active', i === active));
    const el = list.querySelector('.active');
    if (el) { el.scrollIntoView({ block: 'nearest' }); input.setAttribute('aria-activedescendant', el.id); } else input.removeAttribute('aria-activedescendant');
  };
  const render = (query) => {
    const q = query.trim().toLowerCase();
    items = [...select.options].filter((o) => !q || o.textContent.toLowerCase().includes(q));
    list.innerHTML = items.map((o, i) => '<li role="option" id="' + list.id + '-' + i + '" data-index="' + i + '"' + (o.value === select.value ? ' aria-selected="true"' : '') + '>' + esc(o.textContent) + '</li>').join('') ||
      '<li class="combo-empty">No matches</li>';
    active = items.findIndex((o) => o.value === select.value);
    if (q && active < 0 && items.length) active = 0;
    highlight();
  };
  const open = () => { render(''); list.hidden = false; input.setAttribute('aria-expanded', 'true'); input.select(); };
  const close = () => { list.hidden = true; input.setAttribute('aria-expanded', 'false'); showValue(); };
  const choose = (option) => {
    if (option && option.value !== select.value) { select.value = option.value; select.dispatchEvent(new Event('change', { bubbles: true })); }
    close();
  };
  input.addEventListener('focus', open);
  input.addEventListener('click', () => { if (list.hidden) open(); });
  input.addEventListener('input', () => { list.hidden = false; input.setAttribute('aria-expanded', 'true'); render(input.value); });
  input.addEventListener('blur', close);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (list.hidden) open(); else { active = Math.min(items.length - 1, active + 1); highlight(); } }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); highlight(); }
    else if (e.key === 'Enter') { if (!list.hidden) { e.preventDefault(); choose(items[active]); } }
    // Esc closes the list only; without preventDefault it would also close the dialog.
    else if (e.key === 'Escape' && !list.hidden) { e.preventDefault(); e.stopPropagation(); close(); }
  });
  // mousedown (not click) so the choice lands before the input loses focus.
  list.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const li = e.target.closest('[data-index]');
    if (li) choose(items[Number(li.dataset.index)]);
  });
  showValue();
}
let settingsCompany = null;

// Settings: which income account each Karbon task type posts to, per Odoo company. Opened from a Send window
// warning it follows that window's company.
async function openSettings(highlight = []) {
  if ($('sendDialog').open && $('company').value) $('settingsCompany').value = $('company').value;
  const companyId = Number($('settingsCompany').value);
  if (!companyId) { setStatus('No Odoo company is available.', true); return; }
  settingsCompany = companyId;
  $('settingsError').textContent = '';
  $('settingsSave').disabled = true;
  $('settingsBody').innerHTML = '<div class="detail-loading"><span class="spinner big"></span>Loading task types and accounts…</div>';
  if (!$('settingsDialog').open) $('settingsDialog').showModal();
  try {
    const d = await api('api/settings?companyId=' + companyId);
    const options = (selected) => '<option value="">Not mapped</option>' +
      d.accounts.map((a) => '<option value="' + a.id + '"' + (a.id === selected ? ' selected' : '') + '>' + esc(a.label) + '</option>').join('');
    $('settingsBody').innerHTML =
      '<div class="settings-tools"><input id="settingsFilter" type="search" placeholder="Filter task types" aria-label="Filter task types"><span class="muted" id="settingsCount"></span></div>' +
      '<table class="mini"><thead><tr><th>Karbon task type</th><th>Income account</th></tr></thead><tbody>' +
      d.taskTypes.map((w) => '<tr data-type="' + esc(w.toLowerCase()) + '"' + (highlight.includes(w) ? ' class="highlight"' : '') + '><td>' + esc(w) + '</td><td><select data-task-type="' + esc(w) + '" aria-label="Income account for ' + esc(w) + '">' + options(d.mapping[w] ?? null) + '</select></td></tr>').join('') +
      '</tbody></table>';
    document.querySelectorAll('#settingsBody select').forEach(makeSearchable);
    updateSettingsCount();
    $('settingsSave').disabled = false;
    document.querySelector('#settingsBody tr.highlight')?.scrollIntoView({ block: 'center' });
  } catch (err) {
    $('settingsBody').innerHTML = '<p class="bad">' + esc(err.message) + '</p>';
  }
}

function updateSettingsCount() {
  const selects = [...document.querySelectorAll('#settingsBody select')];
  $('settingsCount').textContent = selects.filter((sel) => sel.value).length + ' of ' + selects.length + ' mapped';
}

async function saveSettings(e) {
  e.preventDefault();
  const mapping = {};
  for (const sel of document.querySelectorAll('#settingsBody select')) if (sel.value) mapping[sel.dataset.taskType] = Number(sel.value);
  $('settingsSave').disabled = true;
  $('settingsError').textContent = '';
  try {
    const r = await api('api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: settingsCompany, mapping }) });
    $('settingsDialog').close();
    setStatus('Saved: ' + r.saved + ' task type' + (r.saved === 1 ? '' : 's') + ' mapped to an income account.');
    if ($('sendDialog').open) loadAccountPreview();
  } catch (err) {
    $('settingsError').textContent = err.message;
  } finally {
    $('settingsSave').disabled = false;
  }
}

// Portfolio Mapping: which Odoo analytic account each Karbon Portfolio (client custom field) maps to, per Odoo company.
let portfolioCompany = null;

async function openPortfolio() {
  if ($('sendDialog').open && $('company').value) $('portfolioCompany').value = $('company').value;
  const companyId = Number($('portfolioCompany').value);
  if (!companyId) { setStatus('No Odoo company is available.', true); return; }
  portfolioCompany = companyId;
  $('portfolioError').textContent = '';
  $('portfolioSave').disabled = true;
  $('portfolioBody').innerHTML = '<div class="detail-loading"><span class="spinner big"></span>Loading portfolios and analytic accounts…</div>';
  if (!$('portfolioDialog').open) $('portfolioDialog').showModal();
  try {
    const d = await api('api/portfolio-settings?companyId=' + companyId);
    const options = (selected) => '<option value="">Not mapped</option>' +
      d.accounts.map((a) => '<option value="' + a.id + '"' + (a.id === selected ? ' selected' : '') + '>' + esc(a.label) + (a.plan ? ' · ' + esc(a.plan) : '') + '</option>').join('');
    $('portfolioBody').innerHTML =
      '<div class="settings-tools"><span class="muted" id="portfolioCount"></span></div>' +
      (d.accounts.length ? '' : '<p class="bad">This company has no active analytic accounts in Odoo.</p>') +
      '<table class="mini"><thead><tr><th>Karbon portfolio</th><th>Analytic account</th></tr></thead><tbody>' +
      d.portfolios.map((p) => '<tr><td>' + esc(p) + '</td><td><select data-portfolio="' + esc(p) + '" aria-label="Analytic account for ' + esc(p) + '">' + options(d.mapping[p] ?? null) + '</select></td></tr>').join('') +
      '</tbody></table>';
    document.querySelectorAll('#portfolioBody select').forEach(makeSearchable);
    updatePortfolioCount();
    $('portfolioSave').disabled = false;
  } catch (err) {
    $('portfolioBody').innerHTML = '<p class="bad">' + esc(err.message) + '</p>';
  }
}

function updatePortfolioCount() {
  const selects = [...document.querySelectorAll('#portfolioBody select')];
  if ($('portfolioCount')) $('portfolioCount').textContent = selects.filter((sel) => sel.value).length + ' of ' + selects.length + ' mapped';
}

async function savePortfolio(e) {
  e.preventDefault();
  const mapping = {};
  for (const sel of document.querySelectorAll('#portfolioBody select')) if (sel.value) mapping[sel.dataset.portfolio] = Number(sel.value);
  $('portfolioSave').disabled = true;
  $('portfolioError').textContent = '';
  try {
    const r = await api('api/portfolio-settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId: portfolioCompany, mapping }) });
    $('portfolioDialog').close();
    setStatus('Saved: ' + r.saved + ' portfolio' + (r.saved === 1 ? '' : 's') + ' mapped to an analytic account.');
    if ($('sendDialog').open) loadAccountPreview();
  } catch (err) {
    $('portfolioError').textContent = err.message;
  } finally {
    $('portfolioSave').disabled = false;
  }
}

// Warning shown wherever an invoice has task types with no income account mapped.
function unmappedWarning(types) {
  return '<strong>No income account is mapped for: ' + types.map(esc).join(', ') + '.</strong> ' +
    'Invoices with ' + (types.length === 1 ? 'this task type' : 'these task types') + " can't be sent to Odoo until " + (types.length === 1 ? 'it is' : 'they are') + ' mapped. ' +
    (CAN_CONFIGURE ? '<button type="button" class="link" data-open-settings="' + esc(JSON.stringify(types)) + '">Open GL Mapping</button>' : 'Ask an accounting manager to map them in GL Mapping.');
}

// Send window: the income accounts each selected invoice will post to, read-only. Each line's account comes from its
// Karbon task type (Settings); lines with no task type use the journal's default account.
let previewRequest = 0;
const accountState = { ready: false, blocked: false };

function updateSendButton() {
  $('dlgSend').disabled = !$('company').value || !accountState.ready || accountState.blocked;
}

async function loadAccountPreview() {
  const request = ++previewRequest;
  accountState.ready = false;
  accountState.blocked = false;
  $('dlgWarning').hidden = true;
  updateSendButton();
  const box = $('accountList');
  const abox = $('analyticList');
  if (!$('company').value) {
    box.innerHTML = '<p class="muted">Choose the Odoo company above to check income accounts.</p>';
    abox.innerHTML = '<p class="muted">Choose the Odoo company above to check analytic accounts.</p>';
    return;
  }
  box.innerHTML = '<p class="muted"><span class="spinner"></span> Checking task types in Karbon…</p>';
  abox.innerHTML = '<p class="muted"><span class="spinner"></span> Checking portfolios in Karbon…</p>';
  try {
    const keys = selectedInvoices().map((inv) => inv.key);
    const d = await api('api/posting-preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ invoiceKeys: keys, companyId: Number($('company').value) }) });
    if (request !== previewRequest) return;
    const accountCell = (g) => (!g.taskType
      ? 'Default' + (d.defaultAccount ? ' (' + esc(d.defaultAccount.label) + ')' : '')
      : g.accountId ? esc(g.account || '#' + g.accountId) : '<span class="not-mapped">Not mapped</span>');
    box.innerHTML = '<table class="mini"><thead><tr><th>Invoice</th><th>Task type</th><th>Income account</th><th class="num">Amount</th></tr></thead><tbody>' +
      d.invoices.flatMap((row) => row.groups.map((g, i) =>
        '<tr' + (g.taskType && !g.accountId ? ' class="needs-choice"' : '') + '>' +
        (i === 0 ? '<td rowspan="' + row.groups.length + '">' + esc(row.number) + '</td>' : '') +
        '<td>' + esc(g.taskType || 'No task type') + '</td><td>' + accountCell(g) + '</td>' +
        '<td class="num">' + esc(money(g.amount, row.currency)) + '</td></tr>')).join('') +
      '</tbody></table>';
    abox.innerHTML = '<table class="mini"><thead><tr><th>Invoice</th><th>Portfolio</th><th>Analytic account</th></tr></thead><tbody>' +
      d.analytics.map((a) => '<tr' + (a.portfolio && !a.accountId ? ' class="needs-choice"' : '') + '><td>' + esc(a.number) + '</td><td>' + esc(a.portfolio || 'No portfolio') + '</td><td>' +
        (a.accountId ? esc(a.account) : a.portfolio ? '<span class="not-mapped">Not mapped</span> <span class="muted">(sent without one)</span>' : '<span class="muted">None</span>') + '</td></tr>').join('') +
      '</tbody></table>' +
      (d.unmappedPortfolios.length ? '<p class="muted">No analytic account is mapped for ' + d.unmappedPortfolios.map(esc).join(', ') + ' in this company' +
        (CAN_CONFIGURE ? ': <button type="button" class="link" data-open-portfolio>Open Portfolio Mapping</button>' : '. Ask an accounting manager to map it in Portfolio Mapping.') + '</p>' : '');
    accountState.blocked = d.unmappedTaskTypes.length > 0;
    if (accountState.blocked) { $('dlgWarning').innerHTML = unmappedWarning(d.unmappedTaskTypes); $('dlgWarning').hidden = false; }
    accountState.ready = true;
    updateSendButton();
  } catch (err) {
    if (request === previewRequest) {
      box.innerHTML = '<p class="bad">Could not check task types: ' + esc(err.message) + '</p>';
      abox.innerHTML = '';
    }
  }
}

// Whether the invoices can be sent now; the server works out the accounts itself.
function chosenAccounts() {
  if (!accountState.ready) return { error: 'Wait until the income accounts have loaded' };
  if (accountState.blocked) return { error: 'Map the missing task types in GL Mapping first' };
  return { accounts: {} };
}

// YYYY-MM-DD -> DD-Mon-YY (e.g. 2026-10-15 -> 15-Oct-26), for the timesheet dates of invoice lines.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dmy = (iso) => { const [y, mo, d] = String(iso || '').slice(0, 10).split('-'); return y && MONTHS[Number(mo) - 1] && d ? d + '-' + MONTHS[Number(mo) - 1] + '-' + y.slice(2) : ''; };

const EYE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
let detailRequest = 0;

async function openDetail(key) {
  const inv = state.invoices.find((i) => i.key === key);
  const request = ++detailRequest;
  $('detailTitle').textContent = 'Invoice ' + (inv ? inv.number : '');
  $('detailSub').textContent = inv ? inv.client : '';
  $('detailBody').innerHTML = '<div class="detail-loading"><span class="spinner big"></span>Loading invoice details from Karbon…</div>';
  if (!$('detailDialog').open) $('detailDialog').showModal();
  try {
    const d = await api('api/invoice?key=' + encodeURIComponent(key) + '&companyId=' + encodeURIComponent($('company').value || ''));
    if (request !== detailRequest) return;
    $('detailTitle').textContent = 'Invoice ' + d.number;
    $('detailSub').textContent = [d.client?.name, d.status].filter(Boolean).join(' · ');
    $('detailBody').innerHTML = detailHtml(d);
  } catch (err) {
    if (request === detailRequest) $('detailBody').innerHTML = '<p class="bad">Could not load the invoice: ' + esc(err.message) + '</p>';
  }
}

function detailHtml(d) {
  const m = (v) => (v == null ? '—' : esc(money(v, d.currency)));
  const num = (v) => (v == null ? '—' : esc(new Intl.NumberFormat(undefined, { maximumFractionDigits: 5 }).format(v)));
  const kv = (label, value, wide) => '<div' + (wide ? ' class="wide"' : '') + '><dt>' + esc(label) + '</dt><dd>' + value + '</dd></div>';
  const chip = (label, value) => (value ? '<span class="chip"><b>' + esc(label) + '</b> ' + esc(value) + '</span>' : '');
  const c = d.client || {};
  let html = (d.unmappedTaskTypes && d.unmappedTaskTypes.length ? '<div class="dlg-warning" role="alert">' + unmappedWarning(d.unmappedTaskTypes) + '</div>' : '') +
    '<h3>Invoice</h3><dl class="kv">' +
    kv('Client', '<strong>' + esc(c.name || '') + '</strong>' + (c.type ? ' <span class="muted">(' + esc(c.type) + ')</span>' : ''), true) +
    kv('Invoice date', esc(d.date || '—')) + kv('Due date', esc(d.dueDate || '—')) +
    kv('Address', esc(c.address || '—'), true) + kv('Email', esc(c.email || '—'), true) +
    kv('Status', esc(d.status || '—')) + kv('Currency', esc(d.currency || '—')) +
    kv('Created', esc((d.createdAt || '').slice(0, 10) || '—')) + kv('Last changed', esc((d.updatedAt || '').slice(0, 10) || '—')) +
    kv('Subtotal', m(d.subTotal)) + kv('Tax', m(d.taxTotal)) + kv('Total', '<strong>' + m(d.total) + '</strong>') + kv('Amount due', m(d.amountDue)) +
    '</dl>';

  // Odoo side, highlighted like the list when the amounts differ.
  html += '<h3>Odoo</h3>';
  if (d.odoo) {
    const o = d.odoo;
    const differs = o.amount != null && ((o.currency && o.currency !== d.currency) || Math.abs(o.amount - d.total) >= 0.005);
    html += '<div class="odoo-box' + (differs ? ' diff' : '') + '"><dl class="kv">' +
      kv('Odoo invoice', odooLink(o.id, o.name || 'Draft #' + o.id)) + kv('Status', esc(({ draft: 'Draft', posted: 'Posted' })[o.state] || o.state || '—')) +
      kv('Odoo amount', '<strong>' + esc(money(o.amount, o.currency || d.currency)) + '</strong>') + kv('Company', esc(o.company || '—')) +
      kv('Odoo client', esc(o.partner || '—'), true) + '</dl></div>';
  } else {
    html += '<p class="muted">' + (d.odooError ? 'Odoo could not be checked: ' + esc(d.odooError) : 'Not in Odoo yet.') + '</p>';
  }

  // Line items. Karbon doesn't link lines to work items, but with a single work item every line belongs to it.
  const one = d.work.length === 1 ? d.work[0] : null;
  html += '<h3>Line items</h3><table class="mini"><thead><tr><th>Date</th><th>Description</th>' + (one ? '<th>Work type</th><th>Fee type</th>' : '') +
    '<th class="num">Qty</th><th class="num">Unit price</th><th class="num">Amount</th></tr></thead><tbody>' +
    (d.lines.map((l) => '<tr><td class="nowrap">' + esc(dmy(l.date) || '—') + '</td><td>' + esc(l.description) + '</td>' + (one ? '<td>' + esc(one.workType || '—') + '</td><td>' + esc(one.feeType || '—') + '</td>' : '') +
      '<td class="num">' + num(l.quantity) + '</td><td class="num">' + m(l.unitPrice) + '</td><td class="num">' + m(l.amount) + '</td></tr>').join('') ||
      '<tr><td colspan="7" class="muted">No line items.</td></tr>') +
    '</tbody><tfoot><tr><td colspan="' + (one ? 6 : 4) + '">Total' + (d.taxTotal ? ' (incl. tax ' + m(d.taxTotal) + ')' : '') + '</td><td class="num">' + m(d.total) + '</td></tr></tfoot></table>';

  if (d.work.length) {
    html += '<h3>Work items</h3>' + d.work.map((w) =>
      '<div class="work-card"><div class="work-title"><strong>' + esc(w.workType || 'Work item') + '</strong>' +
      chip('Fee type', w.feeType) + chip('Invoice type', w.invoiceType) + chip('Billed', w.billed == null ? '' : money(w.billed, d.currency)) +
      (w.taxName ? chip('Tax', w.taxName + (w.taxAmount ? ' ' + money(w.taxAmount, d.currency) : '')) : '') + '</div>' +
      (w.timeEntries.length
        ? '<table class="mini"><thead><tr><th>Task type</th><th>Role</th><th class="num">Billed</th></tr></thead><tbody>' +
          w.timeEntries.map((t) => '<tr><td>' + esc(t.taskType || '—') + '</td><td>' + esc(t.role || '—') + '</td><td class="num">' + m(t.billed) + '</td></tr>').join('') + '</tbody></table>'
        : '<p class="muted">No time entries.</p>') +
      '</div>').join('');
  }
  if (d.services.length) {
    html += '<h3>Services</h3><table class="mini"><thead><tr><th>Work type</th><th>Tax</th><th class="num">Billed</th></tr></thead><tbody>' +
      d.services.map((sv) => '<tr><td>' + esc(sv.workType || '—') + '</td><td>' + esc(sv.taxName || '—') + '</td><td class="num">' + m(sv.billed) + '</td></tr>').join('') + '</tbody></table>';
  }
  if (d.expenses.length) {
    html += '<h3>Expenses</h3><table class="mini"><thead><tr><th>Description</th><th>Tax</th><th class="num">Billed</th></tr></thead><tbody>' +
      d.expenses.map((e) => '<tr><td>' + esc(e.description) + '</td><td>' + esc(e.taxName || '—') + '</td><td class="num">' + m(e.billed) + '</td></tr>').join('') + '</tbody></table>';
  }
  if (d.payments.length) {
    html += '<h3>Payments</h3><table class="mini"><thead><tr><th>Reference</th><th>Type</th><th>Date</th><th class="num">Amount</th></tr></thead><tbody>' +
      d.payments.map((p) => '<tr><td>' + esc(p.reference || '—') + '</td><td>' + esc(p.type || '—') + '</td><td>' + esc(p.date || '—') + '</td><td class="num">' + m(p.amount) + '</td></tr>').join('') + '</tbody></table>';
  }
  if (d.customNote || d.paymentInstructions) {
    html += '<h3>Notes</h3>' + (d.customNote ? '<p>' + esc(d.customNote) + '</p>' : '') +
      (d.paymentInstructions ? '<p class="muted">Payment instructions: ' + esc(d.paymentInstructions) + '</p>' : '');
  }
  return html;
}

function odooCell(inv) {
  const r = state.results.get(inv.key);
  if (r?.status === 'sending') return '<span class="warn">Sending…</span>';
  if (r?.status === 'failed') return '<span class="bad">' + esc(r.error) + '</span>';
  const badge = r?.status === 'created' ? '<span class="ok">Created</span> ' : r?.status === 'exists' ? '<span class="warn">Already in Odoo</span> ' : '';
  const o = inv.odoo;
  if (o) return badge + odooLink(o.id, o.name || 'Draft #' + o.id) + (o.company ? '<span class="cell-sub">' + esc(o.company) + '</span>' : '');
  if (r?.id) return badge + odooLink(r.id, r.name || 'Draft #' + r.id);
  return '';
}

function odooAmountCell(inv) {
  const o = inv.odoo;
  if (!o || o.amount == null) return '';
  return esc(money(o.amount, o.currency || inv.currency));
}

const odooClientCell = (inv) => esc(inv.odoo?.partner || state.results.get(inv.key)?.partnerName || '');

// Puts the Odoo details returned after a send onto the rows, so they show the Odoo invoice, amount and client.
function applyOdoo(byKey) {
  for (const [key, info] of Object.entries(byKey || {})) {
    const inv = state.invoices.find((i) => i.key === key);
    if (inv && info) inv.odoo = info;
  }
}

function render() {
  const rows = visible();
  $('table').classList.toggle('reloading', state.loading === 'reload' && state.invoices.length > 0);
  if (state.loading === 'reload' && !state.invoices.length) {
    $('rows').innerHTML = '<tr class="loading-row"><td colspan="12"><span class="inner"><span class="spinner big"></span>Loading approved invoices from Karbon…</span></td></tr>';
  } else $('rows').innerHTML = rows.map((inv) => {
    const done = inOdoo(inv);
    const diff = amountDiffers(inv);
    return '<tr class="' + [done && !diff ? 'done' : '', diff ? 'diff' : ''].join(' ').trim() + '"' + (diff ? ' title="The Odoo amount is different from Karbon"' : '') + '>' +
      '<td><input type="checkbox" data-key="' + esc(inv.key) + '"' + (state.selected.has(inv.key) ? ' checked' : '') + (done || state.busy || !CAN_INVOICE ? ' disabled' : '') + ' aria-label="Select ' + esc(inv.number) + '"></td>' +
      '<td>' + esc(inv.number) + '</td>' +
      '<td>' + esc(inv.date) + '</td><td>' + esc(inv.dueDate) + '</td>' +
      '<td class="client">' + esc(inv.client) + '</td>' +
      '<td class="cf">' + clientFieldCell(inv, 'company') + '</td>' +
      '<td class="cf">' + clientFieldCell(inv, 'portfolio') + '</td>' +
      '<td class="num">' + esc(money(inv.total, inv.currency)) + '</td>' +
      '<td class="num">' + odooAmountCell(inv) + '</td>' +
      '<td>' + odooCell(inv) + '</td><td class="odoo-client">' + odooClientCell(inv) + '</td>' +
      '<td class="actions"><button class="eye" type="button" data-view="' + esc(inv.key) + '" title="View invoice details" aria-label="View details of ' + esc(inv.number) + '">' + EYE_ICON + '</button></td></tr>';
  }).join('') || '<tr><td colspan="12" style="color:var(--muted)">No invoices to show.</td></tr>';

  const selectable = rows.filter((inv) => !inOdoo(inv));
  $('all').checked = selectable.length > 0 && selectable.every((inv) => state.selected.has(inv.key));
  $('all').disabled = state.busy || !selectable.length || !CAN_INVOICE;
  renderMatchInfo(rows);
  renderSortHeaders();
  $('more').hidden = !state.hasMore;
  $('more').disabled = state.busy;
  $('more').innerHTML = state.loading === 'more' ? '<span class="spinner"></span>Loading more…' : 'Load more';
  $('reload').disabled = state.busy;
  $('export').disabled = state.busy || !rows.length;
  const n = state.selected.size;
  $('send').disabled = state.busy || !n || !CAN_INVOICE;
  $('send').textContent = n ? 'Send ' + n + ' to Odoo' : 'Send to Odoo';
}

function loadedSummary() {
  const pending = state.invoices.filter((inv) => !inv.odoo).length;
  const diffs = state.invoices.filter(amountDiffers).length;
  return 'Showing ' + state.invoices.length + (state.total != null ? ' of ' + state.total : '') + ' approved invoices · ' + pending + ' not yet in Odoo' +
    (diffs ? ' · ' + diffs + ' with a different amount in Odoo' : '');
}

// Under the status line while filters are on: how many match, and a way to search all invoices, not just those loaded.
function renderMatchInfo(rows) {
  const box = $('matchInfo');
  if (!filtersActive(filters()) || state.loading === 'reload') { box.hidden = true; return; }
  box.hidden = false;
  let html = '<span>' + rows.length + (rows.length === 1 ? ' invoice matches' : ' invoices match') + ' the filters</span>';
  if (state.hasMore) {
    html += '<span>· only the ' + state.invoices.length + ' loaded invoices were searched</span>' +
      '<button id="loadAll" class="link"' + (state.busy ? ' disabled' : '') + '>Load all ' + (state.total ?? '') + ' to search everything</button>';
  }
  box.innerHTML = html;
}

async function loadAll() {
  state.loadingAll = true;
  while (state.hasMore && state.loadingAll) {
    // A page can fail on a passing network error; try it once more before giving up.
    if (!(await loadInvoices({ append: true })) && !(await loadInvoices({ append: true }))) break;
  }
  state.loadingAll = false;
  render();
}

function clearFilters() {
  for (const id of ['search', 'dateFrom', 'dateTo', 'dueFrom', 'dueTo', 'amountMin', 'amountMax']) $(id).value = '';
  $('diffOnly').checked = false;
  render();
}

// Odoo companies for the Send window (where invoices are posted) and the Settings window (mapping per company).
async function loadCompanies() {
  const { companies, defaultId } = await api('api/companies');
  const options = companies.map((c) =>
    '<option value="' + c.id + '" data-name="' + esc(c.name) + '">' + esc(c.name) + (c.currency ? ' (' + esc(c.currency) + ')' : '') + '</option>').join('');
  $('company').innerHTML = '<option value="">Choose a company…</option>' + options;
  $('settingsCompany').innerHTML = options;
  $('portfolioCompany').innerHTML = options;
  const preselect = companies.length === 1 ? companies[0].id : companies.some((c) => c.id === defaultId) ? defaultId : null;
  if (preselect) { $('company').value = String(preselect); $('settingsCompany').value = String(preselect); $('portfolioCompany').value = String(preselect); }
}

const companyName = () => ($('company').value ? $('company').selectedOptions[0].dataset.name : '');

function updateSendTitle() {
  const n = state.selected.size;
  $('dlgTitle').textContent = 'Send ' + n + ' invoice' + (n === 1 ? '' : 's') + ' to ' + (companyName() || 'Odoo');
}

// A different company means different customers and income accounts, so both are checked again.
function onCompanyChange() {
  if (!$('sendDialog').open) return;
  updateSendTitle();
  $('partnerList').innerHTML = '';
  if (dialogMode() === 'existing') searchPartners();
  loadAccountPreview();
}

async function loadInvoices({ append }) {
  state.busy = true;
  state.loading = append ? 'more' : 'reload';
  setStatus(state.loadingAll ? 'Loading all invoices… ' + state.invoices.length + (state.total != null ? ' of ' + state.total : '') :
    append ? 'Loading more invoices…' : 'Loading approved invoices from Karbon…', false, true);
  render();
  let ok = false;
  try {
    const skip = append ? state.skip : 0;
    const page = await api('api/invoices?skip=' + skip);
    if (!append) { state.invoices = []; state.selected.clear(); state.results.clear(); }
    state.invoices.push(...page.invoices);
    state.skip = skip + page.invoices.length;
    state.total = page.total;
    state.hasMore = page.hasMore;
    state.odooUrl = page.odooUrl;
    if (page.odooError) setStatus('Odoo is unreachable (' + page.odooError + '), so invoices already in Odoo cannot be marked. Check ODOO_URL.', true);
    else setStatus(loadedSummary());
    ok = true;
    loadClientFields({ refresh: !append && state.reloadFields === true });
    state.reloadFields = false;
  } catch (err) {
    setStatus('Could not load invoices: ' + err.message, true);
  } finally {
    state.busy = false;
    state.loading = null;
    render();
  }
  return ok;
}

const selectedInvoices = () => state.invoices.filter((inv) => state.selected.has(inv.key));
const dialogMode = () => $('sendForm').elements.mode.value;
const combineChosen = () => state.selected.size > 1 && $('sendForm').elements.split.value === 'combine';
let partnerTimer = null;
let partnerRequest = 0;

function openSendDialog() {
  const invoices = selectedInvoices();
  if (!invoices.length) return;
  const clients = [...new Set(invoices.map((inv) => inv.client))];
  const totals = {};
  for (const inv of invoices) totals[inv.currency] = (totals[inv.currency] || 0) + inv.total;
  updateSendTitle();
  $('dlgSummary').textContent = Object.entries(totals).map(([cur, t]) => money(t, cur)).join(' + ') + ' · ' +
    (clients.length === 1 ? 'Karbon client: ' + clients[0] : clients.length + ' different Karbon clients');
  $('sendForm').elements.mode.value = 'match';
  $('sendForm').elements.split.value = 'separate';
  $('splitBox').hidden = invoices.length < 2;
  $('partnerSearch').value = clients.length === 1 ? clients[0] : '';
  $('newName').value = clients.length === 1 ? clients[0] : '';
  $('partnerList').innerHTML = '';
  $('dlgError').textContent = '';
  updateDialog();
  $('sendDialog').showModal();
  loadAccountPreview();
}

function updateDialog() {
  const mode = dialogMode();
  $('existingBox').hidden = mode !== 'existing';
  $('newBox').hidden = mode !== 'new';
  if (mode === 'existing' && !$('partnerList').innerHTML) searchPartners();
  const n = state.selected.size;
  const what = combineChosen() ? n + ' as 1 invoice' : String(n);
  $('dlgSend').textContent = mode === 'new' ? 'Create customer and send ' + what : 'Send ' + what;
  updateSendButton();
}

async function searchPartners() {
  const request = ++partnerRequest;
  const list = $('partnerList');
  if (!$('company').value) { list.innerHTML = '<div class="empty">Choose the Odoo company above first.</div>'; return; }
  list.innerHTML = '<div class="empty">Searching…</div>';
  try {
    const { partners } = await api('api/partners?companyId=' + encodeURIComponent($('company').value) + '&q=' + encodeURIComponent($('partnerSearch').value));
    if (request !== partnerRequest) return;
    list.innerHTML = partners.map((p) =>
      '<label><input type="radio" name="partner" value="' + p.id + '" data-name="' + esc(p.name) + '"><span>' + esc(p.name) +
      (p.email ? ' <small>' + esc(p.email) + '</small>' : '') + '</span></label>').join('') ||
      '<div class="empty">No Odoo customers match. Try another search, or create a new customer.</div>';
  } catch (err) {
    if (request === partnerRequest) list.innerHTML = '<div class="empty">' + esc(err.message) + '</div>';
  }
}

async function confirmSend(e) {
  e.preventDefault();
  const companyId = Number($('company').value);
  const mode = dialogMode();
  const combine = combineChosen();
  $('dlgError').textContent = '';
  if (combine) {
    const invoices = selectedInvoices();
    if (new Set(invoices.map((inv) => inv.currency)).size > 1) { $('dlgError').textContent = 'Invoices in different currencies cannot be combined'; return; }
    if (mode === 'match' && new Set(invoices.map((inv) => inv.client)).size > 1) {
      $('dlgError').textContent = 'These are for different Karbon clients: pick an existing or new Odoo customer to combine them';
      return;
    }
  }
  if (!companyId) { $('dlgError').textContent = 'Choose the Odoo company to post to'; return; }
  const picked = chosenAccounts();
  if (picked.error) { $('dlgError').textContent = picked.error; return; }
  let partner = null;
  if (mode === 'existing') {
    const picked = $('partnerList').querySelector('input[name=partner]:checked');
    if (!picked) { $('dlgError').textContent = 'Pick an Odoo customer'; return; }
    partner = { id: Number(picked.value), name: picked.dataset.name };
  } else if (mode === 'new') {
    const name = $('newName').value.trim();
    if (!name) { $('dlgError').textContent = 'Enter the new customer name'; $('newName').focus(); return; }
    $('dlgSend').disabled = true;
    try {
      partner = await api('api/partners', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ companyId, name }) });
    } catch (err) {
      $('dlgError').textContent = 'Could not create customer: ' + err.message;
      return;
    } finally {
      updateSendButton();
    }
  }
  $('sendDialog').close();
  if (combine) sendCombined(partner, picked.accounts);
  else sendSelected(partner, picked.accounts);
}

const pushRequest = (invoiceKeys, companyId, partner, accounts) =>
  api('api/push', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ invoiceKeys, companyId, partnerId: partner?.id ?? null, accounts: accounts || {} }) });

// All selected Karbon invoices go into one Odoo invoice, so every row gets the same result.
async function sendCombined(partner, accounts) {
  const companyId = Number($('company').value);
  const companyName = $('company').selectedOptions[0].dataset.name;
  const keys = selectedInvoices().map((inv) => inv.key);
  state.busy = true;
  for (const key of keys) state.results.set(key, { status: 'sending' });
  setStatus('Creating one Odoo invoice for ' + keys.length + ' Karbon invoices in ' + companyName + '…', false, true);
  render();
  try {
    const r = await pushRequest(keys, companyId, partner, accounts);
    applyOdoo(r.odoo);
    for (const key of keys) { state.results.set(key, r); state.selected.delete(key); }
    setStatus('Done: ' + keys.length + ' Karbon invoices combined into one Odoo invoice in ' + companyName + (r.partnerName ? ' for ' + r.partnerName : '') + '.');
  } catch (err) {
    for (const key of keys) state.results.set(key, { status: 'failed', error: err.message });
    setStatus('Nothing was created: ' + err.message, true);
  }
  state.busy = false;
  render();
}

async function sendSelected(partner, accounts) {
  const companyId = Number($('company').value);
  const companyName = $('company').selectedOptions[0].dataset.name;
  const keys = selectedInvoices().map((inv) => inv.key);
  if (!companyId || !keys.length) return;

  state.busy = true;
  const counts = { created: 0, exists: 0, failed: 0 };
  for (const [i, key] of keys.entries()) {
    state.results.set(key, { status: 'sending' });
    setStatus('Sending ' + (i + 1) + ' of ' + keys.length + ' to ' + companyName + '…', false, true);
    render();
    try {
      const r = await pushRequest([key], companyId, partner, accounts);
      applyOdoo(r.odoo);
      state.results.set(key, r);
      counts[r.status === 'exists' ? 'exists' : 'created']++;
    } catch (err) {
      state.results.set(key, { status: 'failed', error: err.message });
      counts.failed++;
    }
    if (state.results.get(key).status !== 'failed') state.selected.delete(key);
  }
  state.busy = false;
  setStatus('Done: ' + counts.created + ' created in ' + companyName + (partner ? ' for ' + partner.name : '') + ', ' + counts.exists + ' already in Odoo, ' + counts.failed + ' failed.', counts.failed > 0);
  render();
}

// ---- Export to Excel: a real .xlsx (an uncompressed ZIP of SpreadsheetML files) built in the browser ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(bytes) { let c = 0xFFFFFFFF; for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

function zipFiles(files) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of files) {
    const nameBytes = enc.encode(name);
    const data = enc.encode(text);
    const crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);
    local.setUint16(12, 0x21, true); // 1980-01-01
    local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    parts.push(new Uint8Array(local.buffer), nameBytes, data);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true); entry.setUint16(4, 20, true); entry.setUint16(6, 20, true); entry.setUint16(8, 0x0800, true);
    entry.setUint16(14, 0x21, true);
    entry.setUint32(16, crc, true); entry.setUint32(20, data.length, true); entry.setUint32(24, data.length, true);
    entry.setUint16(28, nameBytes.length, true); entry.setUint32(42, offset, true);
    central.push(new Uint8Array(entry.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const size = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, size, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

function xmlText(value) {
  let s = '';
  for (const ch of String(value ?? '')) { const c = ch.charCodeAt(0); if (c >= 32 || c === 9 || c === 10 || c === 13) s += ch; }
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
const excelDate = (iso) => (iso ? (Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) - Date.UTC(1899, 11, 30)) / 86400000 : null);

function buildXlsx(rows) {
  const cols = [
    ['Invoice', 'text', 12], ['Invoice date', 'date', 13], ['Due date', 'date', 13], ['Client', 'text', 36], ['Company', 'text', 20], ['Portfolio', 'text', 20], ['Currency', 'text', 10],
    ['Karbon amount', 'money', 15], ['Odoo amount', 'money', 15], ['Difference', 'money', 13], ['Odoo invoice', 'text', 18],
    ['Odoo status', 'text', 12], ['Odoo company', 'text', 20], ['Odoo client', 'text', 36],
  ];
  const letter = (i) => String.fromCharCode(65 + i);
  const styleOf = { text: 2, date: 3, money: 4 }; // highlighted rows use the same style + 3
  const cell = (ref, kind, value, s) => {
    if (value === null || value === undefined || value === '') return '<c r="' + ref + '" s="' + s + '"/>';
    if (kind === 'text') return '<c r="' + ref + '" s="' + s + '" t="inlineStr"><is><t xml:space="preserve">' + xmlText(value) + '</t></is></c>';
    return '<c r="' + ref + '" s="' + s + '"><v>' + value + '</v></c>';
  };
  let data = '<row r="1">' + cols.map(([title], i) => '<c r="' + letter(i) + '1" s="1" t="inlineStr"><is><t>' + xmlText(title) + '</t></is></c>').join('') + '</row>';
  rows.forEach((inv, n) => {
    const r = n + 2;
    const o = inv.odoo;
    const shade = amountDiffers(inv) ? 3 : 0;
    const values = [
      inv.number, excelDate(inv.date), excelDate(inv.dueDate), inv.client, clientFieldOf(inv, 'company'), clientFieldOf(inv, 'portfolio'), inv.currency, inv.total,
      o?.amount ?? null, o && o.amount != null ? Math.round((o.amount - inv.total) * 100) / 100 : null,
      o ? o.name || 'Draft #' + o.id : '', o ? ({ draft: 'Draft', posted: 'Posted' })[o.state] || o.state : '', o?.company || '', o?.partner || '',
    ];
    data += '<row r="' + r + '">' + values.map((v, i) => cell(letter(i) + r, cols[i][1], v, styleOf[cols[i][1]] + shade)).join('') + '</row>';
  });
  const lastCol = letter(cols.length - 1);
  const lastRow = rows.length + 1;
  const ns = 'http://schemas.openxmlformats.org';
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const sheet = head + '<worksheet xmlns="' + ns + '/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    '<cols>' + cols.map(([, , w], i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>').join('') + '</cols>' +
    '<sheetData>' + data + '</sheetData><autoFilter ref="A1:' + lastCol + lastRow + '"/></worksheet>';
  const xf = (fmt, font, fill) => '<xf numFmtId="' + fmt + '" fontId="' + font + '" fillId="' + fill + '" borderId="0" xfId="0"' +
    (fmt ? ' applyNumberFormat="1"' : '') + (font ? ' applyFont="1"' : '') + (fill ? ' applyFill="1"' : '') + '/>';
  const solid = (rgb) => '<fill><patternFill patternType="solid"><fgColor rgb="' + rgb + '"/><bgColor indexed="64"/></patternFill></fill>';
  const styles = head + '<styleSheet xmlns="' + ns + '/spreadsheetml/2006/main">' +
    '<numFmts count="2"><numFmt numFmtId="164" formatCode="#,##0.00"/><numFmt numFmtId="165" formatCode="yyyy-mm-dd"/></numFmts>' +
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>' +
    '<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' + solid('FF513729') + solid('FFFBEFD9') + '</fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="8">' + xf(0, 0, 0) + xf(0, 1, 2) + xf(0, 0, 0) + xf(165, 0, 0) + xf(164, 0, 0) + xf(0, 0, 3) + xf(165, 0, 3) + xf(164, 0, 3) + '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
  const dollar = String.fromCharCode(36);
  const filterRange = 'Invoices!' + dollar + 'A' + dollar + '1:' + dollar + lastCol + dollar + lastRow;
  const workbook = head + '<workbook xmlns="' + ns + '/spreadsheetml/2006/main" xmlns:r="' + ns + '/officeDocument/2006/relationships">' +
    '<sheets><sheet name="Invoices" sheetId="1" r:id="rId1"/></sheets>' +
    '<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">' + filterRange + '</definedName></definedNames></workbook>';
  const rel = (id, type, target) => '<Relationship Id="' + id + '" Type="' + ns + '/officeDocument/2006/relationships/' + type + '" Target="' + target + '"/>';
  return zipFiles([
    ['[Content_Types].xml', head + '<Types xmlns="' + ns + '/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'],
    ['_rels/.rels', head + '<Relationships xmlns="' + ns + '/package/2006/relationships">' + rel('rId1', 'officeDocument', 'xl/workbook.xml') + '</Relationships>'],
    ['xl/workbook.xml', workbook],
    ['xl/_rels/workbook.xml.rels', head + '<Relationships xmlns="' + ns + '/package/2006/relationships">' + rel('rId1', 'worksheet', 'worksheets/sheet1.xml') + rel('rId2', 'styles', 'styles.xml') + '</Relationships>'],
    ['xl/worksheets/sheet1.xml', sheet],
    ['xl/styles.xml', styles],
  ]);
}

// Exports the rows currently shown, so the filters decide what goes into the file.
function exportExcel() {
  const rows = visible();
  if (!rows.length) { setStatus('Nothing to export: no invoices are shown.', true); return; }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(buildXlsx(rows));
  link.download = 'KarboSync-invoices-' + new Date().toISOString().slice(0, 10) + '.xlsx';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 2000);
  setStatus('Exported ' + rows.length + ' invoice' + (rows.length === 1 ? '' : 's') + ' to Excel' +
    (state.hasMore ? ', from the ' + state.invoices.length + ' loaded. Use Load all first to export from every approved invoice.' : '.'));
}

$('rows').addEventListener('click', (e) => {
  const view = e.target.closest('[data-view]');
  if (view) openDetail(view.dataset.view);
});
// User menu: Settings (accounting managers) and Sign out.
if (CAN_CONFIGURE) { $('settingsBtn').hidden = false; $('portfolioBtn').hidden = false; }
$('userInitials').textContent = $('userName').textContent.trim().split(/ +/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
const setMenu = (open) => { $('userMenu').hidden = !open; $('userBtn').setAttribute('aria-expanded', String(open)); };
$('userBtn').addEventListener('click', (e) => { e.stopPropagation(); setMenu($('userMenu').hidden); });
document.addEventListener('click', (e) => { if (!e.target.closest('.user-menu')) setMenu(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('userMenu').hidden) { setMenu(false); $('userBtn').focus(); } });
$('settingsBtn').addEventListener('click', () => { setMenu(false); openSettings(); });
$('portfolioBtn').addEventListener('click', () => { setMenu(false); openPortfolio(); });
$('portfolioCompany').addEventListener('change', () => openPortfolio());
$('portfolioForm').addEventListener('submit', savePortfolio);
$('portfolioCancel').addEventListener('click', () => $('portfolioDialog').close());
$('portfolioClose').addEventListener('click', () => $('portfolioDialog').close());
$('portfolioBody').addEventListener('change', updatePortfolioCount);
$('settingsCompany').addEventListener('change', () => openSettings());
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-open-settings]');
  if (btn) openSettings(JSON.parse(btn.dataset.openSettings));
  if (e.target.closest('[data-open-portfolio]')) openPortfolio();
});
$('settingsForm').addEventListener('submit', saveSettings);
$('settingsCancel').addEventListener('click', () => $('settingsDialog').close());
$('settingsClose').addEventListener('click', () => $('settingsDialog').close());
$('settingsBody').addEventListener('change', updateSettingsCount);
$('settingsBody').addEventListener('input', (e) => {
  if (e.target.id !== 'settingsFilter') return;
  const q = e.target.value.trim().toLowerCase();
  for (const tr of document.querySelectorAll('#settingsBody tbody tr')) tr.hidden = Boolean(q) && !tr.dataset.type.includes(q);
});
const closeDetail = () => { detailRequest++; $('detailDialog').close(); };
$('detailClose').addEventListener('click', closeDetail);
$('detailClose2').addEventListener('click', closeDetail);
$('detailDialog').addEventListener('click', (e) => { if (e.target === $('detailDialog')) closeDetail(); });
$('rows').addEventListener('change', (e) => {
  const key = e.target.dataset.key;
  if (!key) return;
  e.target.checked ? state.selected.add(key) : state.selected.delete(key);
  render();
});
$('all').addEventListener('change', (e) => {
  for (const inv of visible()) if (!inOdoo(inv)) e.target.checked ? state.selected.add(inv.key) : state.selected.delete(inv.key);
  render();
});
for (const id of ['search', 'dateFrom', 'dateTo', 'dueFrom', 'dueTo', 'amountMin', 'amountMax']) $(id).addEventListener('input', render);
$('hideSent').addEventListener('change', render);
$('diffOnly').addEventListener('change', render);
$('clearFilters').addEventListener('click', clearFilters);
$('export').addEventListener('click', exportExcel);
$('matchInfo').addEventListener('click', (e) => { if (e.target.id === 'loadAll') loadAll(); });
$('company').addEventListener('change', onCompanyChange);
$('send').addEventListener('click', openSendDialog);
$('sendForm').addEventListener('change', (e) => { if (e.target.name === 'mode' || e.target.name === 'split') updateDialog(); });
$('sendForm').addEventListener('submit', confirmSend);
$('dlgCancel').addEventListener('click', () => $('sendDialog').close());
$('partnerSearch').addEventListener('input', () => { clearTimeout(partnerTimer); partnerTimer = setTimeout(searchPartners, 250); });
$('more').addEventListener('click', () => loadInvoices({ append: true }));
$('reload').addEventListener('click', () => { state.reloadFields = true; loadInvoices({ append: false }); });
$('logout').addEventListener('click', async () => {
  setMenu(false); await fetch('api/logout', { method: 'POST' }); location.href = '/login'; });

document.querySelector('thead').addEventListener('click', (e) => {
  const th = e.target.closest('th[data-sort]');
  if (th && e.target.closest('.sort')) toggleSort(th.dataset.sort);
});

loadCompanies().catch((err) => { $('company').innerHTML = '<option value="">Unavailable</option>'; setStatus('Could not load Odoo companies: ' + err.message, true); }).finally(render);
loadInvoices({ append: false });
</script>
</body>
</html>
`;

const LOGIN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · ${APP_NAME}</title>
${BRAND_HEAD}
<style>${BRAND_CSS}
  body { min-height: 100vh; display: grid; place-items: center; padding: 16px;
    background: linear-gradient(160deg, var(--panel) 0%, var(--bg) 55%); }
  form { width: 100%; max-width: 380px; background: var(--surface); border: 1px solid var(--line); border-top: 4px solid var(--accent); border-radius: 14px; padding: 32px 28px; box-shadow: 0 12px 40px rgba(81, 55, 41, 0.12); }
  .brand { flex-direction: column; gap: 8px; text-align: center; margin-bottom: 20px; }
  .brand svg { width: 64px; height: 64px; }
  .brand-name { font-size: 2.4rem; }
  p { color: var(--muted); margin: 0 0 20px; }
  .lead { text-align: center; }
  label { display: block; font-weight: 500; margin: 14px 0 6px; }
  input { width: 100%; font: inherit; color: var(--fg); background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 9px 12px; }
  button { width: 100%; margin-top: 22px; font: inherit; font-weight: 500; color: var(--accent-fg); background: var(--accent); border: 0; border-radius: 8px; padding: 10px; cursor: pointer; }
  button:not(:disabled):hover { background: var(--accent-hover); }
  button:disabled { opacity: 0.6; cursor: wait; }
  .error { margin: 10px 0 0; min-height: 1.45em; color: var(--bad); }
  .by { text-align: center; font-size: 12px; color: var(--muted); margin: 8px 0 0; }
</style>
</head>
<body>
<form id="form">
  <div class="brand">${LOGO_SVG}<span><span class="brand-name">${APP_NAME}</span><span class="brand-tag">${TAGLINE}</span></span></div>
  <p class="lead">Sign in with your Odoo account (database __DB__).</p>
  <label for="login">Odoo username or email</label>
  <input id="login" name="login" autocomplete="username" required autofocus>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required>
  <button id="submit" type="submit">Sign in</button>
  <div id="error" class="error" role="alert"></div>
  <p class="by">by Teakwood Global Services</p>
</form>
<script>
const form = document.getElementById('form');
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const submit = document.getElementById('submit');
  const error = document.getElementById('error');
  submit.disabled = true; submit.textContent = 'Signing in…'; error.textContent = '';
  try {
    const res = await fetch('api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: form.login.value, password: form.password.value }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'Sign-in failed');
    location.href = '/';
  } catch (err) {
    error.textContent = err.message;
    form.password.value = '';
    form.password.focus();
  } finally {
    submit.disabled = false; submit.textContent = 'Sign in';
  }
});
</script>
</body>
</html>
`;
