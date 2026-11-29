// Minimal Odoo JSON-RPC client (works with Odoo Online and self-hosted, v14+).
import { logged, redactOdooArgs } from './apilog.js';

export class OdooClient {
  constructor({ url, db, username, apiKey }) {
    this.url = url;
    this.db = db;
    this.username = username;
    this.apiKey = apiKey;
    this.uid = null;
    this.requestId = 0;
    this.companiesCache = null;
    this.precisionCache = null;
  }

  // Every call is logged (request and response, see apilog.js). Model calls show as "model method" with only their
  // arguments; login calls show with the password replaced, so no secret reaches the log.
  async rpc(service, method, args) {
    const isModelCall = service === 'object' && method === 'execute_kw';
    const action = isModelCall ? `${args[3]} ${args[4]}` : `${service}.${method}`;
    const request = isModelCall ? { args: args[5], kwargs: args[6] } : redactOdooArgs(service, method, args);
    return logged({ service: 'odoo', action, request }, async () => {
      const res = await fetch(`${this.url}/jsonrpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'call',
          params: { service, method, args },
          id: ++this.requestId,
        }),
      });
      if (!res.ok) {
        throw Object.assign(new Error(`Odoo HTTP ${res.status} ${res.statusText}`), { status: res.status });
      }
      const text = await res.text();
      const data = JSON.parse(text);
      if (data.error) {
        const detail = data.error.data?.message || data.error.message;
        throw Object.assign(new Error(`Odoo error: ${detail}`), { status: res.status });
      }
      return { status: res.status, body: data.result, size: text.length };
    });
  }

  async login() {
    this.uid = await this.rpc('common', 'login', [this.db, this.username, this.apiKey]);
    if (!this.uid) throw new Error('Odoo login failed: check ODOO_DB, ODOO_USERNAME and ODOO_API_KEY');
    return this.uid;
  }

  async execute(model, method, args = [], kwargs = {}) {
    if (!this.uid) await this.login();
    return this.rpc('object', 'execute_kw', [this.db, this.uid, this.apiKey, model, method, args, kwargs]);
  }

  searchRead(model, domain, fields, extra = {}) {
    return this.execute(model, 'search_read', [domain], { fields, ...extra });
  }

  // context.allowed_company_ids = [id] makes Odoo pick defaults (journal, accounts, taxes) from that company.
  create(model, values, context) {
    return this.execute(model, 'create', [values], context ? { context } : {});
  }

  // Companies the API user may work in (their Allowed Companies), plus which one is their default. Cached per client.
  async companies({ refresh = false } = {}) {
    if (!this.companiesCache || refresh) {
      if (!this.uid) await this.login();
      const [user] = await this.searchRead('res.users', [['id', '=', this.uid]], ['company_id', 'company_ids']);
      const list = await this.searchRead('res.company', [['id', 'in', user.company_ids]], ['id', 'name', 'currency_id']);
      this.companiesCache = { defaultId: user.company_id[0], list };
    }
    return this.companiesCache;
  }

  // Decimal places Odoo keeps for line quantities and unit prices (Settings > Technical > Decimal Accuracy). Cached.
  async precision() {
    if (!this.precisionCache) {
      const rows = await this.searchRead('decimal.precision', [['name', 'in', ['Product Unit', 'Product Unit of Measure', 'Product Price']]], ['name', 'digits']);
      const digits = (name) => rows.find((row) => row.name === name)?.digits;
      this.precisionCache = {
        quantityDigits: digits('Product Unit') ?? digits('Product Unit of Measure') ?? 2,
        priceDigits: digits('Product Price') ?? 2,
      };
    }
    return this.precisionCache;
  }

  version() {
    return this.rpc('common', 'version', []);
  }
}
