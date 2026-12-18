import { browser } from 'wxt/browser';

/** Where the last list of imported entries is kept for the rest of the session. */
export const SPREADSHEET_DATA_KEY = 'll97SpreadsheetData';

/** localLaw97PaymentObject from DOB NOW. Only the fields used here are listed. */
export interface Ll97PaymentObject {
  LocalLaw97PaymentId: string;
  /** Application number, e.g. LL97000065211. */
  Name: string | null;
  [field: string]: unknown;
}

/** One row of ll97_entries, as returned by the dob-api-fetch API. */
export interface Ll97Entry {
  id: number;
  address: string | null;
  filer_role: string;
  bbl: string;
  bins: string;
  owner_type: string;
  owner_email: string;
  article: string;
  calendar_year: number;
  is_compliance_report_fee: string;
  compliance_report_type: string;
  article_320_selections: string;
  /** The DOB NOW application created for this row; null until then. */
  ll97_payment_object_data: Ll97PaymentObject | null;
  /** "LL" + digits, e.g. LL97000065211. Taken from the payment object's Name; not a database column. */
  transaction_number: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface Ll97EntriesResult {
  count: number;
  importedAt: string | null;
  entries: Ll97Entry[];
  /** Server message, e.g. "Imported 10 entries." (import only). */
  message?: string;
}

/** Base URL of the Laravel app, from SPREADSHEET_ENDPOINT (e.g. http://dob.fetcher:85). */
export function getSpreadsheetEndpoint(): string {
  return (import.meta.env.SPREADSHEET_ENDPOINT ?? '').trim().replace(/\/+$/, '');
}

function apiUrl(path: string): string {
  const base = getSpreadsheetEndpoint();
  if (!base) throw new Error('SPREADSHEET_ENDPOINT is not set in .env.');
  return base + path;
}

async function request(url: string, init: RequestInit): Promise<any> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers: { Accept: 'application/json', ...(init.headers ?? {}) } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error('Could not reach ' + url + ' (' + msg + ').');
  }

  const text = await response.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new Error('API returned HTTP ' + response.status + ' without valid JSON.');
  }

  if (!response.ok) {
    // Laravel validation errors: { message, errors: { field: [msg, ...] } }
    const details = body?.errors ? Object.values(body.errors as Record<string, string[]>).flat() : [];
    const message = details.length ? details.join(' ') : body?.message || 'HTTP ' + response.status;
    throw new Error(message);
  }
  return body;
}

/** Returns the payment object's Name if it is "LL" followed by digits, otherwise null. */
export function getTransactionNumber(payment: Ll97PaymentObject | null | undefined): string | null {
  const name = String(payment?.Name ?? '').trim();
  return /^LL\d+$/.test(name) ? name : null;
}

/** Adds transaction_number to a row that came from the API. */
function withTransactionNumber(entry: Ll97Entry): Ll97Entry {
  return { ...entry, transaction_number: getTransactionNumber(entry.ll97_payment_object_data) };
}

function toResult(body: any): Ll97EntriesResult {
  const entries: Ll97Entry[] = Array.isArray(body?.data) ? body.data.map(withTransactionNumber) : [];
  return {
    count: typeof body?.count === 'number' ? body.count : entries.length,
    importedAt: body?.imported_at ?? null,
    entries,
    message: body?.message,
  };
}

async function remember(result: Ll97EntriesResult): Promise<void> {
  try {
    await browser.storage.session.set({ [SPREADSHEET_DATA_KEY]: result });
  } catch {
    // storage unavailable; caller still gets the data
  }
}

/** GET /api/ll97-entries — the entries from the last import. */
export async function fetchLl97Entries(): Promise<Ll97EntriesResult> {
  const result = toResult(await request(apiUrl('/api/ll97-entries'), { method: 'GET' }));
  await remember(result);
  return result;
}

/** POST /api/ll97-entries/import — uploads the .xlsx; the server truncates ll97_entries and re-imports. */
export async function importLl97Spreadsheet(file: File): Promise<Ll97EntriesResult> {
  const form = new FormData();
  form.append('file', file, file.name);
  const result = toResult(await request(apiUrl('/api/ll97-entries/import'), { method: 'POST', body: form }));
  await remember(result);
  return result;
}

/** PUT /api/ll97-entries/{id}/payment-object — saves the DOB NOW application on the row. */
export async function savePaymentObject(entryId: number, data: Ll97PaymentObject): Promise<Ll97Entry> {
  const body = await request(apiUrl('/api/ll97-entries/' + entryId + '/payment-object'), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data }),
  });
  return withTransactionNumber(body.data);
}

/** Last list of entries fetched this session, if any. */
export async function loadSpreadsheetData(): Promise<Ll97EntriesResult | null> {
  try {
    const res = await browser.storage.session.get(SPREADSHEET_DATA_KEY);
    return (res?.[SPREADSHEET_DATA_KEY] as Ll97EntriesResult | undefined) ?? null;
  } catch {
    return null;
  }
}
