// Income account per Karbon work type. The mapping lives in Odoo as a system parameter, so an accounting manager can
// change it from the KarboSync settings screen without a redeploy:
//   karbosync.income_accounts = { "<companyId>": { "<Karbon work type>": <account.account id>, ... }, ... }
// A work type with no mapping keeps the journal's default income account (Sales Income).

const PARAM = 'karbosync.income_accounts';
const MANAGER_GROUPS = [['account', 'group_account_manager'], ['base', 'group_system']];

// The work types behind an invoice: its work items' and recurring services' WorkType (needs Data expanded).
export function workTypesOf(invoice) {
  return [...new Set((invoice.Data ?? []).map((d) => d.Work?.WorkType || d.Service?.WorkType).filter(Boolean))];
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

// For each invoice: its work types, those with no account mapped (the invoice can't be sent until they are), the
// mapped account, and whether the user must choose because its work types map to different accounts.
// An invoice with no work type at all keeps the journal's default account (accountId null).
export function suggestAccounts(invoices, companyMap = {}) {
  return invoices.map((invoice) => {
    const workTypes = workTypesOf(invoice);
    const unmapped = workTypes.filter((type) => !companyMap[type]);
    const mapped = [...new Set(workTypes.map((type) => companyMap[type]).filter(Boolean))];
    return {
      key: invoice.InvoiceKey,
      number: invoice.InvoiceNumber,
      workTypes,
      unmapped,
      accountId: !unmapped.length && mapped.length === 1 ? mapped[0] : null,
      needsChoice: !unmapped.length && mapped.length > 1,
    };
  });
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
