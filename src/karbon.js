// Minimal client for the Karbon v3 REST API (OData-style paging via @odata.nextLink).
import { logged } from './apilog.js';

const readable = (url) => {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
};

export class KarbonClient {
  constructor({ baseUrl, accessKey, bearerToken }) {
    this.baseUrl = baseUrl;
    this.headers = {
      Authorization: `Bearer ${bearerToken}`,
      AccessKey: accessKey,
      Accept: 'application/json',
    };
  }

  // Every call is logged (request and response, see apilog.js). Headers carry the tokens and are never logged.
  async request(method, pathOrUrl, body) {
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${this.baseUrl}${pathOrUrl}`;
    const shown = url.startsWith(this.baseUrl) ? url.slice(this.baseUrl.length) : url;
    return logged({ service: 'karbon', action: `${method} ${readable(shown)}`, request: body }, async () => {
      const res = await fetch(url, {
        method,
        headers: body ? { ...this.headers, 'Content-Type': 'application/json' } : this.headers,
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      if (!res.ok) {
        const err = new Error(`Karbon ${res.status} ${res.statusText} on ${method} ${url}: ${text}`);
        err.status = res.status;
        throw err;
      }
      return { status: res.status, body: text ? JSON.parse(text) : null, size: text.length };
    });
  }

  get(pathOrUrl) {
    return this.request('GET', pathOrUrl);
  }

  async getAll(path) {
    const items = [];
    let next = path;
    while (next) {
      const page = await this.get(next);
      items.push(...(page.value ?? []));
      next = page['@odata.nextLink'];
    }
    return items;
  }

  // Karbon's $filter doesn't support dates (no ge/gt, InvoiceDate not filterable), so page newest-first
  // and stop once invoices are older than `since` (YYYY-MM-DD).
  async listInvoices({ since } = {}) {
    if (!since) return this.getAll('/Invoices');

    const items = [];
    let next = `/Invoices?$orderby=${encodeURIComponent('InvoiceDate desc')}`;
    while (next) {
      const page = await this.get(next);
      const value = page.value ?? [];
      const recent = value.filter((invoice) => String(invoice.InvoiceDate).slice(0, 10) >= since);
      items.push(...recent);
      next = recent.length === value.length ? page['@odata.nextLink'] : null;
    }
    return items;
  }

  // One page of approved invoices, newest first. Karbon includes the total match count as @odata.count.
  async listApprovedInvoices({ skip = 0, top = 100 } = {}) {
    const filter = encodeURIComponent("InvoiceStatus eq 'Approved'");
    const orderBy = encodeURIComponent('InvoiceDate desc');
    const page = await this.get(`/Invoices?$filter=${filter}&$orderby=${orderBy}&$top=${top}&$skip=${skip}`);
    return { invoices: page.value ?? [], total: page['@odata.count'] ?? null };
  }

  // Every approved invoice, newest first. Karbon's $filter can't do dates, clients or amounts, so searching means
  // fetching them all: the first page gives the total, the rest are fetched a few pages at a time.
  async listAllApprovedInvoices({ pageSize = 100, parallel = 4 } = {}) {
    const first = await this.listApprovedInvoices({ skip: 0, top: pageSize });
    const total = first.total ?? first.invoices.length;
    const skips = [];
    for (let skip = pageSize; skip < total; skip += pageSize) skips.push(skip);
    const pages = [];
    for (let i = 0; i < skips.length; i += parallel) {
      const batch = skips.slice(i, i + parallel).map((skip) => this.listApprovedInvoices({ skip, top: pageSize }));
      pages.push(...(await Promise.all(batch)));
    }
    // An invoice approved between two page fetches can shift a page; drop the duplicate that causes.
    const seen = new Set();
    return [first, ...pages].flatMap((page) => page.invoices).filter((invoice) => !seen.has(invoice.InvoiceKey) && seen.add(invoice.InvoiceKey));
  }

  // One contact's or organization's custom field values (Company, …). Karbon has no bulk version of this.
  getCustomFieldValues(entityKey) {
    return this.get(`/CustomFieldValues/${encodeURIComponent(entityKey)}`);
  }

  // Names of all work types set up in Karbon (Settings > Work types), cached for a few minutes.
  async listWorkTypes() {
    if (!this.workTypesCache || Date.now() - this.workTypesCache.at > 5 * 60 * 1000) {
      const settings = await this.get('/TenantSettings');
      this.workTypesCache = { at: Date.now(), names: (settings.WorkTypes ?? []).map((w) => w.Name).filter(Boolean).sort((a, b) => a.localeCompare(b)) };
    }
    return this.workTypesCache.names;
  }

  // Everything Karbon has on one invoice: lines, payments, and the work items, services and expenses behind it
  // (Data carries WorkType, FeeType, InvoiceType and the time entries' TaskTypeName).
  getInvoiceDetails(invoiceKey) {
    return this.get(`/Invoices/${encodeURIComponent(invoiceKey)}?$expand=LineItems,Payments,Data`);
  }

  async getInvoice(invoiceKey) {
    return this.get(`/Invoices/${encodeURIComponent(invoiceKey)}?$expand=LineItems`);
  }}
