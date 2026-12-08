// Income account per Karbon task type (the task type of the time entry behind each invoice line). The mapping lives in
// Odoo as a system parameter, so an accounting manager can change it from the KarboSync settings screen without a
// redeploy:
//   karbosync.task_type_accounts = { "<companyId>": { "<Karbon task type>": <account.account id>, ... }, ... }
// (The earlier work-type mapping, karbosync.income_accounts, is no longer read.)
// A line with no task type (fixed fee, no time entry) keeps the journal's default income account.

const PARAM = 'karbosync.task_type_accounts';
const MANAGER_GROUPS = [['account', 'group_account_manager'], ['base', 'group_system']];

// The task type behind each of an invoice's lines (needs LineItems and Data expanded), in line order; null when a line
// has none. Karbon doesn't link a line to its time entry, but each time-billed line is one time entry with the same
// amount, so lines are matched to time entries by amount. When equal amounts carry different task types the pairing
// is arbitrary, but each account still gets the same total. An invoice without lines becomes one Odoo line for its
// total (see mapLines): it gets the task type only when all its time entries share one.
export function lineTaskTypes(invoice) {
  if (!(invoice.LineItems ?? []).length) {
    const types = [...new Set((invoice.Data ?? []).flatMap((d) => d.Work?.TimeEntries ?? []).map((e) => e.TaskTypeName).filter(Boolean))];
    return [types.length === 1 ? types[0] : null];
  }
  return lineTimeEntries(invoice).map((match) => match?.entry.TaskTypeName || null);
}

// The invoice's own time entry (Data > Work > TimeEntries) behind each line, matched by amount as above, with the key
// of its work item: [{ entry, workItemKey } | null] in line order.
export function lineTimeEntries(invoice) {
  const cents = (v) => Math.round(Number(v ?? 0) * 100);
  const pool = (invoice.Data ?? []).flatMap((d) => (d.Work?.TimeEntries ?? []).map((entry) => ({ entry, workItemKey: d.EntityKey, cents: cents(entry.Billed), used: false })));
  return (invoice.LineItems ?? []).map((line) => {
    const match = pool.find((e) => !e.used && e.cents === cents(line.Amount ?? line.Total));
    if (!match) return null;
    match.used = true;
    return { entry: match.entry, workItemKey: match.workItemKey };
  });
}

export async function readAccountMap(odoo) {
  const raw = await odoo.execute('ir.config_parameter', 'get_param', [PARAM]);
  try {
    const map = raw ? JSON.parse(raw) : {};
    return map && typeof map === 'object' ? map : {};
  } catch {
    return {};
  }
}

// Replaces one company's mapping, keeping the other companies' as they are.
export async function writeCompanyAccountMap(odoo, companyId, mapping) {
  const map = await readAccountMap(odoo);
  map[String(companyId)] = mapping;
  await odoo.execute('ir.config_parameter', 'set_param', [PARAM, JSON.stringify(map)]);
}

// Income accounts a company can post to, for the settings screen and the Send window.
export async function incomeAccounts(odoo, companyId) {
  const accounts = await odoo.searchRead(
    'account.account',
    [['account_type', 'in', ['income', 'income_other']], ['active', '=', true]],
    ['id', 'code', 'name'],
    { order: 'code', context: { allowed_company_ids: [companyId] } },
  );
  return accounts.map((a) => ({ id: a.id, label: `${a.code} ${a.name}`.trim() }));
}

// The account a line gets when nothing is mapped: the default account of the sales journal invoices go to.
export async function defaultIncomeAccount(odoo, companyId, journalId) {
  const domain = journalId ? [['id', '=', journalId], ['company_id', '=', companyId]] : [['type', '=', 'sale'], ['company_id', '=', companyId]];
  const [journal] = await odoo.searchRead('account.journal', domain, ['default_account_id'], {
    limit: 1,
    order: 'sequence, id',
    context: { allowed_company_ids: [companyId] },
  });
  const account = journal?.default_account_id;
  return account ? { id: account[0], label: account[1] } : null;
}

// One company's mapping, keeping only accounts the company can still post to, plus those accounts.
export async function companyMapping(odoo, companyId) {
  const [map, accounts] = await Promise.all([readAccountMap(odoo), incomeAccounts(odoo, companyId)]);
  const allowed = new Set(accounts.map((a) => a.id));
  const mapping = Object.fromEntries(Object.entries(map[String(companyId)] ?? {}).filter(([, id]) => allowed.has(id)));
  return { mapping, accounts, allowed };
}

// For each invoice: the account of each line (null = journal default), its task types, those with no account mapped
// (the invoice can't be sent until they are), and per task type the amount and account, for the Send window.
export function suggestAccounts(invoices, companyMap = {}) {
  return invoices.map((invoice) => {
    const types = lineTaskTypes(invoice);
    const amounts = (invoice.LineItems ?? []).length ? invoice.LineItems.map((l) => Number(l.Amount ?? l.Total ?? 0)) : [Number(invoice.InvoiceTotal ?? 0)];
    const taskTypes = [...new Set(types.filter(Boolean))];
    const groups = new Map();
    types.forEach((type, i) => {
      const group = groups.get(type) ?? { taskType: type, accountId: type ? companyMap[type] ?? null : null, amount: 0, lines: 0 };
      group.amount = Math.round((group.amount + amounts[i]) * 100) / 100;
      group.lines++;
      groups.set(type, group);
    });
    return {
      key: invoice.InvoiceKey,
      number: invoice.InvoiceNumber,
      currency: invoice.CurrencyCode ?? '',
      taskTypes,
      unmapped: taskTypes.filter((type) => !companyMap[type]),
      lineAccounts: types.map((type) => (type ? companyMap[type] ?? null : null)),
      groups: [...groups.values()],
    };
  });
}

// Odoo analytic account per Karbon Portfolio (a list custom field on the client), per company, also kept as a system
// parameter: karbosync.portfolio_analytic = { "<companyId>": { "<Portfolio option>": <account.analytic.account id> } }
const PORTFOLIO_PARAM = 'karbosync.portfolio_analytic';

export async function readPortfolioMap(odoo) {
  const raw = await odoo.execute('ir.config_parameter', 'get_param', [PORTFOLIO_PARAM]);
  try {
    const map = raw ? JSON.parse(raw) : {};
    return map && typeof map === 'object' ? map : {};
  } catch {
    return {};
  }
}

// Replaces one company's Portfolio mapping, keeping the other companies' as they are.
export async function writeCompanyPortfolioMap(odoo, companyId, mapping) {
  const map = await readPortfolioMap(odoo);
  map[String(companyId)] = mapping;
  await odoo.execute('ir.config_parameter', 'set_param', [PORTFOLIO_PARAM, JSON.stringify(map)]);
}

// Active analytic accounts a company can use: shared ones (no company) and the company's own, with their plan.
export async function analyticAccounts(odoo, companyId) {
  const accounts = await odoo.searchRead(
    'account.analytic.account',
    [['company_id', 'in', [companyId, false]], ['active', '=', true]],
    ['id', 'code', 'name', 'plan_id'],
    { order: 'plan_id, code, name', context: { allowed_company_ids: [companyId] } },
  );
  return accounts.map((a) => ({ id: a.id, label: `${a.code || ''} ${a.name}`.trim(), plan: a.plan_id?.[1] ?? null }));
}

// Accounting managers and Odoo administrators may change the mapping.
export async function canConfigure(odoo, uid) {
  const xmlids = await odoo.searchRead(
    'ir.model.data',
    ['|', ...MANAGER_GROUPS.map(([module, name]) => ['&', ['module', '=', module], ['name', '=', name]]).flat()],
    ['res_id'],
  );
  const groupIds = xmlids.map((x) => x.res_id);
  if (!groupIds.length) return false;
  return (await odoo.execute('res.users', 'search_count', [[['id', '=', uid], ['all_group_ids', 'in', groupIds]]])) > 0;
}
