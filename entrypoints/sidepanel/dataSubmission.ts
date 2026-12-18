import { browser } from 'wxt/browser';
import { checkImportDataPage } from './scraperChecks';
import type { Ll97PaymentObject } from './spreadsheetApi';

export interface OwnerFetchResult {
  ok: boolean;
  /** Why it failed, when ok is false. */
  error?: string;
  /** Labels of the Owner Information boxes that now have a value. */
  filled: string[];
  /** Labels of the boxes DOB NOW returned nothing for. */
  empty: string[];
}

/** Selects "Owner's Representative" under "Are you an:". Do this before filling in the owner, because it resets those boxes. */
export async function selectOwnerRepRadio(): Promise<{ ok: boolean; error?: string }> {
  const page = await checkImportDataPage();
  if (page.tabId === null) return { ok: false, error: page.detail };

  try {
    const results = await browser.scripting.executeScript({
      target: { tabId: page.tabId },
      world: 'MAIN',
      func: selectOwnerRepRadioInPage,
    });
    const result = results[0]?.result as { ok: boolean; error?: string } | null | undefined;
    return result ?? { ok: false, error: 'The DOB NOW page returned no result.' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Runs inside the DOB NOW page, so it can't use anything defined outside this function. */
async function selectOwnerRepRadioInPage(): Promise<{ ok: boolean; error?: string }> {
  try {
    const radio = document.querySelector<HTMLInputElement>('#txtRequestorType2');
    if (!radio) return { ok: false, error: 'The radio is not on the page.' };
    if (!radio.checked) {
      if (radio.disabled) return { ok: false, error: 'The radio is locked.' };
      radio.click();
      if (!radio.checked) return { ok: false, error: 'It did not stay selected.' };
    }

    // DOB NOW now resets the stakeholder boxes and loads the representative (the logged-in user).
    // Wait until its own requests have finished and the representative is there.
    const element = (window as any).angular.element(radio);
    const http = element.injector().get('$http');
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const deadline = Date.now() + 15000;
    await wait(300);
    while (http.pendingRequests.length > 0 || !element.scope().FormLLRObj?.OwnerRep?.Email) {
      if (Date.now() > deadline) {
        return { ok: false, error: "DOB NOW did not load the representative's details within 15 seconds." };
      }
      await wait(150);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Looks up the owner by email in DOB NOW and fills in the Owner Information boxes on the open form. */
export async function fetchAndFillOwner(email: string): Promise<OwnerFetchResult> {
  const page = await checkImportDataPage();
  if (page.tabId === null) return { ok: false, error: page.detail, filled: [], empty: [] };

  try {
    const results = await browser.scripting.executeScript({
      target: { tabId: page.tabId },
      world: 'MAIN', // run as the page itself: same login, cookies and AngularJS
      func: fetchAndFillOwnerInPage,
      args: [email],
    });
    const result = results[0]?.result as OwnerFetchResult | null | undefined;
    return result ?? { ok: false, error: 'The DOB NOW page returned no result.', filled: [], empty: [] };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), filled: [], empty: [] };
  }
}

/**
 * Runs inside the DOB NOW page, so it can't use anything defined outside this function.
 * The auth token is read and used here and never leaves the page.
 */
async function fetchAndFillOwnerInPage(email: string): Promise<OwnerFetchResult> {
  const fail = (error: string): OwnerFetchResult => ({ ok: false, error, filled: [], empty: [] });
  const same = (a: unknown, b: string) => String(a ?? '').trim().toLowerCase() === b.trim().toLowerCase();

  // The Owner Information boxes on the form.
  const boxes: Record<string, string> = {
    Email: 'email-lookup[ng-model="FormLLRObj.Owner"] input',
    'First Name': '#txtOWPWAppFirstName',
    'Middle Initial': '#txtOWPWAppMiddleName',
    'Last Name': '#txtOWPWAppLastName',
    'Business Name': '#txtPWOwnerBusinessName',
    'Business Address': '#txtPWOwnerStAddress',
    City: '#txtPWOwnerCity',
    State: '#txtPWOwnerState',
    'Zip Code': '#txtPWOwnerZip',
    'Business Telephone': '#txtPWOwnerTelephone',
  };

  try {
    // 1. Find the form before sending anything.
    const anchor = document.querySelector(boxes['Business Name']!);
    const scope = (window as any).angular?.element(anchor)?.scope?.();
    if (!anchor || !scope?.FormLLRObj) return fail('The Owner Information section is not on the page.');

    // 2. Read the login details DOB NOW keeps in sessionStorage.
    const user = JSON.parse(sessionStorage.getItem('ngStorage-currentUser') ?? 'null');
    const authToken = user?.AuthToken;
    const systemUser = user?.qewiDetails?.QeqiGuid ?? user?.qewiDetails?.QewiGuid;
    if (!authToken) return fail('AuthToken not found. Log in to DOB NOW again.');
    if (!systemUser) return fail('qewiDetails.QeqiGuid not found in the DOB NOW session.');

    // 3. Fetch the owner.
    const response = await fetch(
      'https://a810-dobnow.nyc.gov/Publish/WrapperService/WrapperService.svc/GetCustomerSuggestionsByEmail',
      {
        method: 'POST',
        credentials: 'include',
        headers: {
          accept: 'application/json, text/plain, */*',
          'content-type': 'application/json;charset=UTF-8',
          authtoken: authToken,
          systemuser: systemUser,
        },
        body: JSON.stringify({ EmailOrLicenseNumber: email }),
        signal: AbortSignal.timeout(30000),
      }
    );
    if (!response.ok) return fail('DOB NOW answered HTTP ' + response.status + '.');

    // 4. Find the record whose Email is exactly the one we asked for, wherever it sits in the response.
    const findOwner = (value: any): Record<string, unknown> | null => {
      if (typeof value === 'string' && /^\s*[[{]/.test(value)) {
        try {
          return findOwner(JSON.parse(value)); // some services return JSON inside a string
        } catch {
          return null;
        }
      }
      if (!value || typeof value !== 'object') return null;
      if (same(value.Email, email)) return value;
      for (const child of Object.values(value)) {
        const found = findOwner(child);
        if (found) return found;
      }
      return null;
    };
    const owner = findOwner(await response.json());
    if (!owner) return fail('DOB NOW returned no owner with exactly this email.');

    // 5. Unlock the boxes, then hand the record to the form, which fills them in.
    for (const selector of Object.values(boxes)) {
      document.querySelector<HTMLInputElement>(selector)?.removeAttribute('disabled');
    }
    scope.$apply(() => {
      scope.FormLLRObj.Owner = { ...owner };
    });

    // 6. Make sure the form kept our owner, then report which boxes have a value.
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (!same(scope.FormLLRObj.Owner?.Email, email)) return fail('DOB NOW replaced the owner after it was filled in.');
    const hasValue = (label: string) => Boolean(document.querySelector<HTMLInputElement>(boxes[label]!)?.value.trim());
    const labels = Object.keys(boxes);
    return { ok: true, filled: labels.filter(hasValue), empty: labels.filter((l) => !hasValue(l)) };
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

export interface FormOptionsResult {
  ok: boolean;
  error?: string;
  /** What was selected, in order, e.g. 'Owner Type: Corporation'. */
  selected: string[];
}

/** Selects Owner Type (from the spreadsheet), Article 320, Calendar Year 2025, "Yes" for the compliance report fee, and the two Article 320 questions. */
export async function selectFormOptions(ownerType: string): Promise<FormOptionsResult> {
  const page = await checkImportDataPage();
  if (page.tabId === null) return { ok: false, error: page.detail, selected: [] };

  try {
    const results = await browser.scripting.executeScript({
      target: { tabId: page.tabId },
      world: 'MAIN',
      func: selectFormOptionsInPage,
      args: [ownerType],
    });
    const result = results[0]?.result as FormOptionsResult | null | undefined;
    return result ?? { ok: false, error: 'The DOB NOW page returned no result.', selected: [] };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), selected: [] };
  }
}

/** Runs inside the DOB NOW page, so it can't use anything defined outside this function. */
async function selectFormOptionsInPage(ownerType: string): Promise<FormOptionsResult> {
  const selected: string[] = [];
  const checks: { label: string; stillSet: () => boolean }[] = [];
  const clean = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

  // Retry for up to 10 seconds: the page adds and unlocks fields as earlier ones are answered.
  const waitFor = async <T>(what: string, find: () => T | null): Promise<T> => {
    const deadline = Date.now() + 10000;
    for (;;) {
      const found = find();
      if (found) return found;
      if (Date.now() > deadline) throw new Error(what + ' was not available.');
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  };

  // Dropdowns: find the option by its text, then select that option's value.
  const selectByText = async (label: string, selector: string, text: string) => {
    const find = () => document.querySelector<HTMLSelectElement>(selector);
    const value = await waitFor(label + ' "' + text + '"', () => {
      const select = find();
      if (!select || select.disabled) return null;
      return Array.from(select.options).find((o) => o.value !== '' && clean(o.text) === clean(text))?.value ?? null;
    });
    const select = find()!;
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true })); // tells AngularJS it changed
    selected.push(label + ': ' + text);
    checks.push({ label, stillSet: () => find()?.value === value });
  };

  const selectRadio = async (label: string, selector: string) => {
    const find = () => document.querySelector<HTMLInputElement>(selector);
    const radio = await waitFor(label, () => {
      const el = find();
      return el && !el.disabled ? el : null;
    });
    if (!radio.checked) radio.click();
    selected.push(label);
    checks.push({ label, stillSet: () => find()?.checked === true });
  };

  // Article 320 questions, which only exist after "Yes" is selected.
  // Picks the option at `index` if its label starts with `text`, otherwise any option whose label does.
  const selectByLabel = async (label: string, name: string, index: number, text: string) => {
    const options = () => Array.from(document.querySelectorAll<HTMLInputElement>('[name="' + name + '"]'));
    const textOf = (el: HTMLInputElement) => clean(el.parentElement?.textContent ?? '');
    const matches = (el?: HTMLInputElement) => Boolean(el && textOf(el).startsWith(clean(text)));
    const find = () => {
      const all = options();
      if (matches(all[index])) return all[index]!;
      const byText = all.find(matches);
      if (byText) return byText;
      // No readable text beside it: trust the position. Any other text means the list is different.
      return all[index] && textOf(all[index]!) === '' ? all[index]! : null;
    };

    let option: HTMLInputElement;
    try {
      option = await waitFor(label, () => {
        const el = find();
        return el && !el.disabled ? el : null;
      });
    } catch {
      const seen = options().map((el) => '"' + textOf(el) + '"').join(', ') || 'nothing';
      throw new Error(label + ' "' + text + '" was not available. The page shows: ' + seen);
    }
    if (!option.checked) option.click();
    selected.push(label + ': ' + text);
    checks.push({ label, stillSet: () => find()?.checked === true });
  };

  try {
    await selectByText('Owner Type', '#ddlPWOwnerType', ownerType);
    await selectRadio('Article 320', '#rblArticleTypeValue1'); // first: it clears and unlocks the fields below it
    await selectByText('Calendar Year', '#ddlComplianceReportYear', '2025');
    await selectRadio('LL97 compliance report fee: Yes', '#rdFilingComplianceReport1');
    await selectByLabel('Article 320 type', 'rdArticle320TypeDetails', 0, 'Annual building emissions report');
    await selectByLabel('Article 320 selections', 'rdApplyArticle320Filing', 5, 'None');

    // Answering one question can clear another, so check them all once the page settles.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const lost = checks.filter((c) => !c.stillSet()).map((c) => c.label);
    if (lost.length > 0) return { ok: false, error: 'DOB NOW cleared: ' + lost.join(', '), selected };
    return { ok: true, selected };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), selected };
  }
}

/** Runs a function inside the DOB NOW page and returns its result. */
async function runInDobNowPage<A extends unknown[], R>(
  func: (...args: A) => Promise<R>,
  args: A
): Promise<R | { ok: false; error: string }> {
  const page = await checkImportDataPage();
  if (page.tabId === null) return { ok: false, error: page.detail };
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId: page.tabId },
      world: 'MAIN',
      func: func as (...args: unknown[]) => Promise<R>,
      args,
    });
    return (results[0]?.result as R | null | undefined) ?? { ok: false, error: 'The DOB NOW page returned no result.' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export type CreatePaymentResult = { ok: true; requestId: string } | { ok: false; error: string };
export type GetPaymentResult = { ok: true; payment: Ll97PaymentObject } | { ok: false; error: string };

/** 1st request: creates the application in DOB NOW. Every call creates a new one. */
export function createPayment(ownerEmail: string): Promise<CreatePaymentResult> {
  return runInDobNowPage(createPaymentInPage, [ownerEmail]);
}

/** 2nd request: reads the application back, using the RequestId from createPayment(). */
export function getPayment(requestId: string): Promise<GetPaymentResult> {
  return runInDobNowPage(getPaymentInPage, [requestId]);
}

/** Runs inside the DOB NOW page, so it can't use anything defined outside this function. */
async function createPaymentInPage(ownerEmail: string): Promise<CreatePaymentResult> {
  let sent = false;
  const fail = (error: string): CreatePaymentResult => ({
    ok: false,
    error: sent ? error + ' The application may still have been created: check DOB NOW before trying again.' : error,
  });

  try {
    const angular = (window as any).angular;
    const form = angular?.element(document.getElementById('frmCP')).scope()?.FormLLRObj;
    const user = JSON.parse(sessionStorage.getItem('ngStorage-currentUser') ?? 'null');
    const systemUser = user?.qewiDetails?.QeqiGuid ?? user?.qewiDetails?.QewiGuid;
    if (!form) return fail('The form is not on the page.');
    if (!user?.AuthToken || !systemUser) return fail('Login details not found. Log in to DOB NOW again.');
    if (String(form.Owner?.Email ?? '').trim().toLowerCase() !== ownerEmail.trim().toLowerCase()) {
      return fail('The owner on the form is not ' + ownerEmail + '.');
    }
    if (!form.OwnerRep?.Email) return fail("The representative's details are not on the form.");
    if (!form.OwnerTypeId) return fail('Owner Type is not selected on the form.');

    const body = {
      localLaw97PaymentObject: {
        ApplicationNumber: null,
        LocalLaw97PaymentId: null, // null = create a new application
        SingleOwnerOrConsistOfACoopOrCondo: true,
        ApplicantTypeId: '2', // Owner's Representative
        OwnerRep: form.OwnerRep, // loaded by DOB NOW: the logged-in user
        Owner: form.Owner,
        OwnerTypeId: form.OwnerTypeId,
        ArticleUnderLL97Id: '1', // Article 320
        FilingComplianceReport: true,
        AnnualBuildingEmissionReport: true,
        AllThatAppliesTo320None: true,
        ReportYearId: null,
        ExtToFileCompliance: false,
        ComplianceReportECBOrPECM: null,
        MediatedResolution: null,
        UnexpectedUnforeseeableEvent321: null,
        EligibleEnergyConservationAltProj: null,
        RefArticle321PaymentConfirmationNumber: '',
        Article321PaymentConfirmationNumber: '',
        RelatedPaymentNumbers: '',
        LL97PaymentNtoNObjectList: [],
        LL97ReportYear: '2025',
        Article3207AdjustmentApplication: false,
        IsSubmitted: false,
      },
    };

    sent = true;
    const response = await fetch(
      'https://a810-dobnow.nyc.gov/Publish/LocalLawWrapper/LL97WrapperServices.svc/CreateUpdatetLocalLaw97Payment',
      {
        method: 'POST',
        credentials: 'include',
        headers: {
          accept: 'application/json, text/plain, */*',
          'content-type': 'application/json;charset=UTF-8',
          authtoken: user.AuthToken,
          systemuser: systemUser,
        },
        body: angular.toJson(body), // like JSON.stringify, but drops AngularJS's own $$ fields
        signal: AbortSignal.timeout(60000),
      }
    );
    if (!response.ok) return fail('DOB NOW answered HTTP ' + response.status + '.');
    const result = await response.json();
    if (!result?.IsSuccess) {
      return fail('DOB NOW refused it: ' + (result?.ErrorDescription || result?.ErrorCode || 'no reason given') + '.');
    }
    if (!result.RequestId) return fail('DOB NOW sent no RequestId.');
    return { ok: true, requestId: result.RequestId };
  } catch (err) {
    return fail((err instanceof Error ? err.message : String(err)) + '.');
  }
}

/** Runs inside the DOB NOW page, so it can't use anything defined outside this function. */
async function getPaymentInPage(requestId: string): Promise<GetPaymentResult> {
  try {
    const user = JSON.parse(sessionStorage.getItem('ngStorage-currentUser') ?? 'null');
    const systemUser = user?.qewiDetails?.QeqiGuid ?? user?.qewiDetails?.QewiGuid;
    if (!user?.AuthToken || !systemUser) return { ok: false, error: 'Login details not found. Log in to DOB NOW again.' };

    const response = await fetch(
      'https://a810-dobnow.nyc.gov/Publish/LocalLawWrapper/LL97WrapperServices.svc/GetLocalLaw97Payment/' +
        encodeURIComponent(requestId),
      {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          accept: 'application/json, text/plain, */*',
          authtoken: user.AuthToken,
          systemuser: systemUser,
        },
        signal: AbortSignal.timeout(30000),
      }
    );
    if (!response.ok) return { ok: false, error: 'DOB NOW answered HTTP ' + response.status + '.' };
    const result = await response.json();
    const payment = result?.localLaw97PaymentObject;
    if (!result?.IsSuccess || !payment) {
      return { ok: false, error: result?.ErrorDescription || result?.ErrorCode || 'DOB NOW sent no application.' };
    }
    if (String(payment.LocalLaw97PaymentId).toLowerCase() !== requestId.toLowerCase()) {
      return { ok: false, error: 'DOB NOW sent a different application.' };
    }
    return { ok: true, payment };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** One BIN as returned by ValidateBinDetailsForLL97. Only the fields used here are listed. */
export interface DobBin {
  Bin: string;
  BBL: string;
  TaxLot: string;
  LocalLaw97BBLId: string;
  IsBinValidForLL97: boolean;
  [field: string]: unknown;
}

export type FetchBinsResult = { ok: true; bins: DobBin[] } | { ok: false; error: string };
export type ConfirmBinsResult = { ok: true } | { ok: false; error: string };

/** "4450422, 4433884" -> ["4450422", "4433884"] */
export function parseBins(bins: string): string[] {
  return [...new Set(bins.split(',').map((bin) => bin.trim()).filter(Boolean))];
}

/** The BINs already on an application. */
export function binsOnPayment(payment: Ll97PaymentObject): string[] {
  const list = payment.LocalLaw97BinsListObjectList;
  return Array.isArray(list) ? list.map((item) => String(item.Bin)) : [];
}

export function sameBins(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((bin) => b.includes(bin));
}

/** Splits the row's BINs into the ones DOB NOW accepts and the ones it doesn't. BINs not in the row end up in `unused`. */
export function matchBins(wanted: string[], bbl: string, found: DobBin[]) {
  const usable = found.filter((item) => item.BBL === bbl && item.IsBinValidForLL97 === true);
  return {
    matched: wanted.flatMap((bin) => usable.find((item) => item.Bin === bin) ?? []),
    missing: wanted.filter((bin) => !usable.some((item) => item.Bin === bin)),
    unused: found.map((item) => item.Bin).filter((bin) => !wanted.includes(bin)),
  };
}

/** Fetches every BIN under a 10-digit BBL. */
export async function fetchBins(bbl: string, article: string, year: string): Promise<FetchBinsResult> {
  if (!/^\d{10}$/.test(bbl)) return { ok: false, error: 'BBL "' + bbl + '" is not 10 digits.' };
  // 4033120008 -> 4|03312|0008 (borough | block | lot)
  const path = [bbl.slice(0, 1) + '|' + bbl.slice(1, 6) + '|' + bbl.slice(6), article, year];
  return runInDobNowPage(fetchBinsInPage, [path.map(encodeURIComponent).join('/')]);
}

/** Puts the chosen BINs on the application. Everything else is sent back unchanged. */
export function confirmBins(payment: Ll97PaymentObject, bins: DobBin[]): Promise<ConfirmBinsResult> {
  const updated: Ll97PaymentObject = {
    ...payment,
    LocalLaw97BinsListObjectList: bins.map((bin) => ({
      ...bin,
      IsSelected: true,
      Adjustment3207Id: '4', // Not Applicable
      Lot: bin.TaxLot,
      LocalLaw97BblId: bin.LocalLaw97BBLId, // same value, different capitals: DOB NOW sends both
      LocalLaw97PaymentApplicationId: payment.LocalLaw97PaymentId,
    })),
  };
  return runInDobNowPage(confirmBinsInPage, [updated]);
}

/** Runs inside the DOB NOW page, so it can't use anything defined outside this function. */
async function fetchBinsInPage(path: string): Promise<FetchBinsResult> {
  try {
    const user = JSON.parse(sessionStorage.getItem('ngStorage-currentUser') ?? 'null');
    const systemUser = user?.qewiDetails?.QeqiGuid ?? user?.qewiDetails?.QewiGuid;
    if (!user?.AuthToken || !systemUser) return { ok: false, error: 'Login details not found. Log in to DOB NOW again.' };

    const response = await fetch(
      'https://a810-dobnow.nyc.gov/Publish/LocalLawWrapper/LL97WrapperServices.svc/ValidateBinDetailsForLL97/' + path,
      {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          accept: 'application/json, text/plain, */*',
          authtoken: user.AuthToken,
          systemuser: systemUser,
        },
        signal: AbortSignal.timeout(30000),
      }
    );
    if (!response.ok) return { ok: false, error: 'DOB NOW answered HTTP ' + response.status + '.' };
    const result = await response.json();
    if (!result?.IsSuccess || !Array.isArray(result.PublicportalBoroBlockLot)) {
      return { ok: false, error: result?.ErrorDescription || result?.ErrorCode || 'DOB NOW sent no BINs.' };
    }
    return { ok: true, bins: result.PublicportalBoroBlockLot };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Runs inside the DOB NOW page, so it can't use anything defined outside this function. */
async function confirmBinsInPage(payment: Ll97PaymentObject): Promise<ConfirmBinsResult> {
  try {
    const user = JSON.parse(sessionStorage.getItem('ngStorage-currentUser') ?? 'null');
    const systemUser = user?.qewiDetails?.QeqiGuid ?? user?.qewiDetails?.QewiGuid;
    if (!user?.AuthToken || !systemUser) return { ok: false, error: 'Login details not found. Log in to DOB NOW again.' };

    const response = await fetch(
      'https://a810-dobnow.nyc.gov/Publish/LocalLawWrapper/LL97WrapperServices.svc/CreateUpdatetLocalLaw97Payment',
      {
        method: 'POST',
        credentials: 'include',
        headers: {
          accept: 'application/json, text/plain, */*',
          'content-type': 'application/json;charset=UTF-8',
          authtoken: user.AuthToken,
          systemuser: systemUser,
        },
        body: JSON.stringify({ localLaw97PaymentObject: payment }),
        signal: AbortSignal.timeout(60000),
      }
    );
    if (!response.ok) return { ok: false, error: 'DOB NOW answered HTTP ' + response.status + '.' };
    const result = await response.json();
    if (!result?.IsSuccess) {
      return { ok: false, error: result?.ErrorDescription || result?.ErrorCode || 'DOB NOW refused it without a reason.' };
    }
    if (String(result.RequestId).toLowerCase() !== payment.LocalLaw97PaymentId.toLowerCase()) {
      return { ok: false, error: 'DOB NOW answered for a different application: ' + result.RequestId };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
