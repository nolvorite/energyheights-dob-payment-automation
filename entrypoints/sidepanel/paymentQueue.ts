// Payment Queue: every step lives in this file. App.vue only shows the state below and calls startPaymentAutomation().
import { ref, watch } from 'vue';
import { browser } from 'wxt/browser';
import { showPageLogBox } from './pageLogBox';
import { LOCAL_LAW_PAYMENT_DASHBOARD_URL } from './scraperChecks';
import type { Ll97Entry } from './spreadsheetApi';

/** The steps each payment goes through, in order. More are added here as we program them. */
export type PaymentMode =
  | 'recognizing_data' // find the row on the dashboard and open it
  | 'proceed_to_pay' // click "Proceed To Pay" on the opened application
  | 'payment_confirmation' // click "Pay Now" in the Payment Confirmation modal, then wait for the CityPay page
  | 'enter_payment_details' // on the CityPay page: open the Credit Card tab, fill in billing, click "Continue"
  | 'payment_method_page' // on the BillPreview page: select "Pay by credit card", click "Next"
  | 'payment_information_page' // on the PaymentInfo page: fill in the ZIP and card, click "Next"
  | 'payment_review' // on the PaymentReview page: click the final "Pay Now". THIS CHARGES THE CARD
  | 'payment_results'; // on the PaymentComplete page: read the result, exit, go back to the dashboard, next row

export interface PaymentLog {
  id: number;
  time: string;
  message: string;
  /** True once the payment this line belongs to is completed. */
  done: boolean;
}

// ---------------------------------------------------------------- state

/** Step the current payment is in; null until the button is clicked. */
export const paymentMode = ref<PaymentMode | null>(null);
/** The submitted rows being paid in this run. */
export const paymentRows = ref<Ll97Entry[]>([]);
/** Which row of paymentRows we are on. 0 = the first one. */
export const current_payment_queue_index = ref(0);
export const paymentOpen = ref(false);
/** True while the loop is working, so a second click can't start it twice. */
export const paymentRunning = ref(false);
export const paymentLogs = ref<PaymentLog[]>([]);
/** True while a DOB NOW tab is on the dashboard page. Enables the button. */
export const dashboardOpen = ref(false);

/**
 * Transaction number -> "Paid", "Paid (exempted)", "Payment failed" or "Check payment", for the list of imported entries.
 * Only kept while the panel is open: every run reads the status from the dashboard again.
 */
export const paymentResults = ref<Record<string, string>>({});

/** The tab this run works in: DOB NOW first, then the CityPay payment page. The log box is shown there. */
let paymentTabId: number | null = null;
/** The DOB NOW tab, to come back to after each payment. */
let dobNowTabId: number | null = null;

/** Seconds to wait before each step. Can be changed during a run; a step that is already waiting keeps its old value. */
export const paymentInterval = ref<number | string>(0);

/** A step that takes longer than this (the interval wait not included) has failed. */
const STEP_TIME_LIMIT_MS = 60000;
/** How many times one row is tried before moving on to the next. */
const MAX_TRIES = 3;

/** When the current step runs out of time. Every wait below stops at this moment. */
let stepDeadline = 0;
let currentTry = 1;
/** True once the final "Pay Now" may have been clicked for this row. From then on the row is never tried again. */
let finalPayClicked = false;
/** Payment tabs that were already open before "Pay Now", so that only our own window gets closed. */
let paymentTabsBefore: number[] | null = null;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Gives the current step a full time limit from now. */
function restartStepTimer(limitMs = STEP_TIME_LIMIT_MS) {
  stepDeadline = Date.now() + limitMs;
}

/** Ends the current step as failed; the loop then restarts the row. */
function failStep(reason: string): never {
  throw new Error(reason);
}

/** Adds one line to the Payment Queue log box. */
function logPayment(message: string) {
  paymentLogs.value.push({
    id: paymentLogs.value.length + 1,
    time: new Date().toLocaleTimeString(),
    message,
    done: false,
  });
}

// Show the last 3 lines in the box on the page we're working in, one update at a time.
let pageLogUpdate: Promise<void> = Promise.resolve();
watch(
  paymentLogs,
  () => {
    pageLogUpdate = pageLogUpdate.then(async () => {
      const tabId = paymentTabId ?? (await findDashboardTab());
      if (tabId === null) return;
      await showPageLogBox(paymentLogs.value.slice(-3).map(({ message, done }) => ({ message, done })), tabId);
    });
  },
  { deep: true }
);

// ---------------------------------------------------------------- dashboard page

/** True only for .../Publish/LocalLawPayment/index.html#!/dashBoard (capitals don't matter). */
export function isDashboardUrl(url?: string): boolean {
  return (url ?? '').toLowerCase().replace(/\/$/, '') === LOCAL_LAW_PAYMENT_DASHBOARD_URL.toLowerCase();
}

/** The tab that is on the dashboard page, or null. The active tab wins if there are several. */
async function findDashboardTab(): Promise<number | null> {
  try {
    const tabs = await browser.tabs.query({ url: 'https://a810-dobnow.nyc.gov/*' });
    const onDashboard = tabs.filter((tab) => tab.status === 'complete' && isDashboardUrl(tab.url));
    return (onDashboard.find((tab) => tab.active) ?? onDashboard[0])?.id ?? null;
  } catch {
    return null;
  }
}

/** Called by the regular status check in App.vue. */
export async function checkDashboardPage(): Promise<void> {
  dashboardOpen.value = (await findDashboardTab()) !== null;
}

// ---------------------------------------------------------------- CityPay payment page

const PAYMENT_PAGE_URL = 'https://a836-citypay.nyc.gov/citypay/dobnow/enterPaymentDetails';

/** The tab, in any window, that has the CityPay payment page open and loaded, or null. */
async function findPaymentPage(): Promise<number | null> {
  const tabs = await browser.tabs.query({ url: 'https://a836-citypay.nyc.gov/*' });
  return tabs.find((tab) => isLoadedAt(tab, PAYMENT_PAGE_URL))?.id ?? null;
}

/** True when the tab has finished loading this address. Capitals and anything after "?" don't matter. */
function isLoadedAt(tab: { url?: string; status?: string }, address: string): boolean {
  const current = (tab.url ?? '').split(/[?#;]/)[0]!.replace(/\/$/, '');
  return tab.status === 'complete' && current.toLowerCase() === address.toLowerCase();
}

/** Waits until this same tab has loaded the given address. False when the step runs out of time or the window is closed. */
async function waitForTabAt(tabId: number, address: string): Promise<boolean> {
  while (Date.now() < stepDeadline) {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab) return false;
    if (isLoadedAt(tab, address)) return true;
    await sleep(500);
  }
  return false;
}

/** Checks twice a second until the payment page is open, or the step runs out of time. */
async function waitForPaymentPage(): Promise<number | null> {
  while (Date.now() < stepDeadline) {
    const tabId = await findPaymentPage();
    if (tabId !== null) return tabId;
    await sleep(500);
  }
  return null;
}

/** Ids of all open tabs on the two payment sites. */
async function openPaymentTabs(): Promise<number[]> {
  const tabs = await browser.tabs.query({ url: ['https://a836-citypay.nyc.gov/*', 'https://www3.thepayplace.com/*'] });
  return tabs.map((tab) => tab.id).filter((id): id is number => id !== undefined);
}

const PAYMENT_METHOD_PAGE_URL = 'https://www3.thepayplace.com/nycdof/dob/dobnow/BillPreview.aspx';
const PAYMENT_INFORMATION_PAGE_URL = 'https://www3.thepayplace.com/nycdof/dob/dobnow/PaymentInfo.aspx';
const PAYMENT_REVIEW_PAGE_URL = 'https://www3.thepayplace.com/nycdof/dob/dobnow/PaymentReview.aspx';
const PAYMENT_RESULTS_PAGE_URL = 'https://www3.thepayplace.com/nycdof/dob/dobnow/PaymentComplete.aspx';

/** Billing details from .env. */
const BILLING = {
  WXT_PAY_FIRST_NAME: import.meta.env.WXT_PAY_FIRST_NAME,
  WXT_PAY_LAST_NAME: import.meta.env.WXT_PAY_LAST_NAME,
  WXT_PAY_ADDRESS1: import.meta.env.WXT_PAY_ADDRESS1,
  WXT_PAY_CITY: import.meta.env.WXT_PAY_CITY,
  WXT_PAY_STATE: import.meta.env.WXT_PAY_STATE,
  WXT_PAY_ZIP: import.meta.env.WXT_PAY_ZIP,
  WXT_PAY_PHONE: import.meta.env.WXT_PAY_PHONE,
  WXT_PAY_EMAIL: import.meta.env.WXT_PAY_EMAIL,
} as Record<string, string | undefined>;

/** ZIP and card details from .env. Never log these. */
const CARD = {
  WXT_PAY_ZIP: import.meta.env.WXT_PAY_ZIP,
  WXT_PAY_CARD_NAME: import.meta.env.WXT_PAY_CARD_NAME,
  WXT_PAY_CARD_NUMBER: import.meta.env.WXT_PAY_CARD_NUMBER,
  WXT_PAY_CARD_EXP_MONTH: import.meta.env.WXT_PAY_CARD_EXP_MONTH,
  WXT_PAY_CARD_EXP_YEAR: import.meta.env.WXT_PAY_CARD_EXP_YEAR,
  WXT_PAY_CARD_CVV: import.meta.env.WXT_PAY_CARD_CVV,
} as Record<string, string | undefined>;

// ---------------------------------------------------------------- start

/** Back to the starting state. Called on every new upload. */
export function resetPaymentQueue() {
  paymentMode.value = null;
  paymentRows.value = [];
  paymentResults.value = {};
  current_payment_queue_index.value = 0;
  paymentLogs.value = [];
  paymentOpen.value = false;
}

/** Runs when "Start Payment Automation" is clicked. `rows` = the rows that were submitted. */
export async function startPaymentAutomation(rows: Ll97Entry[]) {
  if (paymentRunning.value || rows.length === 0) return;
  paymentRunning.value = true;
  try {
    paymentTabId = null;
    dobNowTabId = null;
    startNewRow();
    paymentLogs.value = [];
    paymentOpen.value = true;
    paymentRows.value = rows;
    logPayment('Initializing');
    logPayment('Payments to process: ' + rows.length);

    paymentMode.value = 'recognizing_data';
    logPayment('mode: ' + paymentMode.value);

    current_payment_queue_index.value = 0;
    logPayment('current_payment_queue_index: ' + current_payment_queue_index.value);

    await runPaymentLoop();
  } catch (err) {
    logPayment('Stopped: ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    paymentRunning.value = false;
  }
}

// ---------------------------------------------------------------- the loop

/** Works through paymentRows. Each pass waits for the interval, then runs the step named by paymentMode for the current row. */
async function runPaymentLoop() {
  while (current_payment_queue_index.value < paymentRows.value.length) {
    const entry = paymentRows.value[current_payment_queue_index.value]!;

    // The interval is read once here, so a change applies from the next step
    const seconds = Math.max(0, Number(paymentInterval.value) || 0);
    if (seconds > 0) {
      logPayment('Waiting ' + seconds + ' seconds before ' + paymentMode.value);
      await sleep(seconds * 1000);
    }

    restartStepTimer();
    let keepGoing: boolean;
    try {
      keepGoing = await runStep(entry);
    } catch (err) {
      keepGoing = await restartRow(entry, err instanceof Error ? err.message : String(err));
    }
    if (!keepGoing) return;
  }
}

/** Runs the current step. Returns false when the queue is finished. A failed step throws (see failStep). */
async function runStep(entry: Ll97Entry): Promise<boolean> {
  switch (paymentMode.value) {
    case 'recognizing_data': {
      const transactionNumber = entry.transaction_number;
      if (!transactionNumber) {
        logPayment('Skipped: this row has no transaction number.');
        return goToNextPayment(false);
      }

      const tabId = dobNowTabId ?? (await findDashboardTab());
      if (tabId === null || !(await waitForDashboard(tabId))) failStep('the dashboard page is not open.');
      dobNowTabId = tabId;
      paymentTabId = tabId;
      logPayment('Dashboard page found');

      // Put the transaction number in the table's "Transaction Number" box
      const typed = await pollPage(tabId, typeTransactionNumberInPage, transactionNumber);
      if (!typed.done) failStep(typed.info);
      logPayment('Entered in the Transaction Number box: ' + transactionNumber);

      // Wait for exactly one row. Exempted and already paid rows are skipped
      const status = await pollPage(tabId, readPaymentStatusInPage, transactionNumber);
      if (!status.done) failStep('could not read the payment status: ' + status.info);
      logPayment('Found in the table: ' + transactionNumber);
      const isExempted = /^exempt(ed)?$/i.test(status.info);
      if (isExempted || /^paid$/i.test(status.info)) {
        logPayment('Payment status: ' + status.info + '. Marked as paid, skipping ' + transactionNumber);
        paymentResults.value[transactionNumber] = isExempted ? 'Paid (exempted)' : 'Paid';
        return goToNextPayment();
      }
      logPayment('Payment status: ' + status.info);
      delete paymentResults.value[transactionNumber]; // forget the result of an earlier try

      // Click the row's "View" button
      const opened = await pollPage(tabId, openApplicationInPage, transactionNumber);
      if (!opened.done) failStep('could not open ' + transactionNumber + ': ' + opened.info);
      logPayment('Opened ' + transactionNumber);

      paymentMode.value = 'proceed_to_pay';
      logPayment('mode: ' + paymentMode.value);
      return true;
    }

    case 'proceed_to_pay': {
      const clicked = await pollPage(paymentTabId!, clickProceedToPayInPage, entry.transaction_number!);
      if (!clicked.done) failStep('could not click "Proceed To Pay": ' + clicked.info);
      logPayment('Clicked "Proceed To Pay". Amount due: ' + clicked.info);

      paymentMode.value = 'payment_confirmation';
      logPayment('mode: ' + paymentMode.value);
      return true;
    }

    case 'payment_confirmation': {
      const ready = await pollPage(paymentTabId!, payNowInPage, 'find');
      if (!ready.done) failStep('"Pay Now" did not appear: ' + ready.info);
      logPayment('"Pay Now" button is ready. Amount: ' + ready.info);

      // An old payment page could be mistaken for this one
      if ((await findPaymentPage()) !== null) {
        logPayment('Another CityPay payment page is open. Please close it.');
        while ((await findPaymentPage()) !== null) {
          if (Date.now() > stepDeadline) failStep('another CityPay payment page was still open.');
          await sleep(500);
        }
      }
      paymentTabsBefore = await openPaymentTabs();

      // One try only, so it can never be clicked twice
      const clicked = await pollPage(paymentTabId!, payNowInPage, 'click', { once: true });
      if (!clicked.done) failStep('could not click "Pay Now": ' + clicked.info);
      logPayment('Clicked "Pay Now". Waiting for the payment page...');

      const paymentPage = await waitForPaymentPage();
      if (paymentPage === null) failStep('the payment page did not open in time. Check that pop-ups are allowed for DOB NOW.');
      paymentTabId = paymentPage; // from here on we work in the new window, and the log box moves there
      logPayment('Payment page opened for ' + entry.transaction_number);

      paymentMode.value = 'enter_payment_details';
      logPayment('mode: ' + paymentMode.value);
      return true;
    }

    case 'enter_payment_details': {
      const loaded = await pollPage(paymentTabId!, paymentPageLoadedInPage, '');
      if (!loaded.done) failStep('the payment page did not finish loading: ' + loaded.info);
      logPayment('Payment page has loaded');

      const tabClicked = await pollPage(paymentTabId!, clickCreditCardTabInPage, '');
      if (!tabClicked.done) failStep('could not click "Credit Card": ' + tabClicked.info);
      logPayment('Clicked "Credit Card"');

      const tabOpen = await pollPage(paymentTabId!, creditCardTabOpenInPage, '');
      if (!tabOpen.done) failStep(tabOpen.info);
      logPayment('Credit Card section is open');

      const filled = await pollPage(paymentTabId!, fillBillingInPage, JSON.stringify(BILLING));
      if (!filled.done) failStep('billing information not filled in: ' + filled.info);
      logPayment('Billing information filled in');

      // One try only, so it can't be sent twice
      const continued = await pollPage(paymentTabId!, clickOnceInPage, '#cc_process_payment_button', { once: true });
      if (!continued.done) failStep('could not click "Continue": ' + continued.info);
      logPayment('Clicked "Continue". Waiting for the payment method page...');

      if (!(await waitForTabAt(paymentTabId!, PAYMENT_METHOD_PAGE_URL))) failStep('the payment method page did not open.');

      paymentMode.value = 'payment_method_page';
      logPayment('mode: ' + paymentMode.value);
      return true;
    }

    case 'payment_method_page': {
      const selected = await pollPage(paymentTabId!, selectCreditCardInPage, '');
      if (!selected.done) failStep('could not select "Pay by credit card": ' + selected.info);
      logPayment('Selected "Pay by credit card"');

      // One try only, so it can't be sent twice
      const next = await pollPage(paymentTabId!, clickOnceInPage, '#ctl00_MainContent_btnNext', { once: true });
      if (!next.done) failStep('could not click "Next": ' + next.info);
      logPayment('Clicked "Next". Waiting for the Payment Information page...');

      if (!(await waitForTabAt(paymentTabId!, PAYMENT_INFORMATION_PAGE_URL))) failStep('the Payment Information page did not open.');
      paymentMode.value = 'payment_information_page';
      logPayment('mode: ' + paymentMode.value);
      return true;
    }

    case 'payment_information_page': {
      const filled = await pollPage(paymentTabId!, fillCardInPage, JSON.stringify(CARD));
      if (!filled.done) failStep('payment information not filled in: ' + filled.info);
      logPayment('Payment information filled in');

      // This page can show a CAPTCHA. That part is for a person, who then clicks "Next"
      const captcha = await pollPage(paymentTabId!, captchaShownInPage, '', { once: true });
      if (captcha.done) {
        logPayment('CAPTCHA on the page: please solve it and click "Next" yourself.');
        restartStepTimer(300000); // a person gets 5 minutes
      } else {
        // One try only, so it can't be sent twice
        const next = await pollPage(paymentTabId!, clickOnceInPage, '#ctl00_MainContent_btnNext', { once: true });
        if (!next.done) failStep('could not click "Next": ' + next.info);
        logPayment('Clicked "Next". Waiting for the Payment Review page...');
      }

      if (!(await waitForTabAt(paymentTabId!, PAYMENT_REVIEW_PAGE_URL))) failStep('the Payment Review page did not open.');
      paymentMode.value = 'payment_review';
      logPayment('mode: ' + paymentMode.value);
      return true;
    }

    case 'payment_review': {
      logPayment('Now on the "Payment Review" page for ' + entry.transaction_number);
      const review = await pollPage(paymentTabId!, paymentReviewReadyInPage, '');
      if (!review.done) failStep('the Payment Review page is not ready: ' + review.info);
      logPayment('Total to pay: ' + review.info);

      // THIS CHARGES THE CARD. One try only, so it can never be clicked twice
      finalPayClicked = true;
      const paid = await pollPage(paymentTabId!, clickOnceInPage, '#ctl00_MainContent_btnNext[value="Pay Now"]', { once: true });
      if (!paid.done && paid.info !== NO_ANSWER) {
        finalPayClicked = false; // the page answered that there was nothing to click
        failStep('could not click "Pay Now": ' + paid.info);
      }
      // With no answer the page may have moved on right after the click, so the results page decides
      logPayment('Clicked "Pay Now". Waiting for the payment results...');
      restartStepTimer(); // the payment gets a full minute of its own

      if (!(await waitForTabAt(paymentTabId!, PAYMENT_RESULTS_PAGE_URL))) failStep('the results page did not open.');
      paymentMode.value = 'payment_results';
      logPayment('mode: ' + paymentMode.value);
      return true;
    }

    case 'payment_results': {
      logPayment('Now on the "Payment Results" page');
      const transactionNumber = entry.transaction_number!;
      const result = await pollPage(paymentTabId!, readPaymentResultInPage, '', { maxMs: 15000 });
      if (result.info === 'declined') {
        paymentResults.value[transactionNumber] = 'Payment failed';
        logPayment('Payment was declined. Marked as payment failed: ' + transactionNumber);
      } else if (result.info === 'succeeded') {
        paymentResults.value[transactionNumber] = 'Paid';
        logPayment('Payment succeeded. Marked as paid: ' + transactionNumber);
      } else {
        paymentResults.value[transactionNumber] = 'Check payment';
        logPayment('Result not recognized, please check ' + transactionNumber + '. The page says: ' + result.info);
      }

      // Exit, then close the payment window
      const exited = await pollPage(paymentTabId!, clickOnceInPage, '#ctl00_MainContent_btnExit', { once: true });
      if (exited.done) {
        logPayment('Clicked "Exit"');
        await waitForTabToLeave(paymentTabId!, PAYMENT_RESULTS_PAGE_URL);
      } else {
        logPayment('Could not click "Exit": ' + exited.info);
      }
      await browser.tabs.remove(paymentTabId!).catch(() => {}); // it may have closed by itself
      paymentTabId = dobNowTabId;
      logPayment('Payment window closed');

      // Back to the DOB NOW tab, and from there to the dashboard for the next row
      const back = await returnToDashboard(dobNowTabId!);
      if (!back.done) failStep('could not go back to the dashboard: ' + back.info);

      return goToNextPayment(result.info === 'succeeded');
    }

    default:
      return false; // no mode set
  }
}

/** A new row starts with a clean slate. */
function startNewRow() {
  currentTry = 1;
  finalPayClicked = false;
  paymentTabsBefore = null;
}

/** After a failed step: marks the row as failed, closes our payment window, refreshes the dashboard and starts the row again. */
async function restartRow(entry: Ll97Entry, reason: string): Promise<boolean> {
  const transactionNumber = entry.transaction_number ?? '';
  logPayment('Failed at ' + paymentMode.value + ': ' + reason);

  if (!finalPayClicked) {
    paymentResults.value[transactionNumber] = 'Payment failed';
    logPayment('Marked as payment failed: ' + transactionNumber);
  } else if (!paymentResults.value[transactionNumber]) {
    paymentResults.value[transactionNumber] = 'Check payment';
    logPayment('The payment may have gone through. Please check ' + transactionNumber + ' in DOB NOW.');
  }

  const ours = (await openPaymentTabs()).filter((id) => paymentTabsBefore && !paymentTabsBefore.includes(id));
  if (paymentTabId !== null && paymentTabId !== dobNowTabId) ours.push(paymentTabId);
  for (const id of new Set(ours)) await browser.tabs.remove(id).catch(() => {});
  paymentTabId = dobNowTabId;

  const back: PollResult =
    dobNowTabId === null ? { done: false, info: 'the dashboard page is not open.' } : await returnToDashboard(dobNowTabId, true);
  if (!back.done) {
    logPayment('Stopped: could not go back to the dashboard: ' + back.info);
    return false;
  }

  // Never a second try after the final "Pay Now": that could charge the card twice
  if (finalPayClicked) return goToNextPayment(false);
  if (currentTry >= MAX_TRIES) {
    logPayment('Failed ' + MAX_TRIES + ' times, moving on: ' + transactionNumber);
    return goToNextPayment(false);
  }
  currentTry += 1;
  paymentTabsBefore = null;
  paymentMode.value = 'recognizing_data';
  logPayment('Trying ' + transactionNumber + ' again (try ' + currentTry + ' of ' + MAX_TRIES + ')');
  return true;
}

/** Waits until the tab has finished loading a page other than `address`, or has closed. */
async function waitForTabToLeave(tabId: number, address: string): Promise<void> {
  const deadline = Math.min(stepDeadline, Date.now() + 30000);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab || (tab.status === 'complete' && !isLoadedAt(tab, address))) return;
  }
}

/** Waits until the tab has loaded the dashboard page. */
async function waitForDashboard(tabId: number): Promise<boolean> {
  while (Date.now() < stepDeadline) {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab) return false;
    if (tab.status === 'complete' && isDashboardUrl(tab.url)) return true;
    await sleep(300);
  }
  return false;
}

/** Shows the DOB NOW tab again, opens the dashboard page in it and closes a leftover Payment Confirmation window. */
async function returnToDashboard(tabId: number, refresh = false): Promise<PollResult> {
  restartStepTimer(); // going back gets its own time limit
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab) return { done: false, info: 'the DOB NOW tab was closed.' };
  await browser.windows.update(tab.windowId!, { focused: true }).catch(() => {});
  await browser.tabs.update(tabId, { active: true });
  logPayment('Back on the DOB NOW tab: ' + (tab.url ?? '').split('?')[0]);

  await browser.tabs.update(tabId, { url: LOCAL_LAW_PAYMENT_DASHBOARD_URL });
  if (refresh) {
    await sleep(500);
    await browser.tabs.reload(tabId);
    logPayment('Refreshed the page');
    await sleep(1000); // let the reload begin before checking that it has finished
  }
  if (!(await waitForDashboard(tabId))) return { done: false, info: 'the dashboard page did not open.' };
  // Left open, the next row could click the previous row's "Pay Now"
  return pollPage(tabId, closeOldConfirmationInPage, '');
}

/** Moves to the next payment, back at the first step. `completed` turns the log green. Returns false after the last one. */
function goToNextPayment(completed = true): boolean {
  if (completed) for (const log of paymentLogs.value) log.done = true; // green and bold in the page box
  if (current_payment_queue_index.value >= paymentRows.value.length - 1) {
    logPayment('Payment queue finished.');
    return false;
  }
  current_payment_queue_index.value += 1;
  startNewRow();
  paymentMode.value = 'recognizing_data';
  logPayment('current_payment_queue_index: ' + current_payment_queue_index.value);
  return true;
}

// ---------------------------------------------------------------- recognizing_data

/** recognizing_data: puts the number in the table's "Transaction Number" box. */
function typeTransactionNumberInPage(transactionNumber: string): PollResult {
  // The column is found by its heading: the ids in this table are generated by the page
  const label = Array.from(document.querySelectorAll<HTMLElement>('.ui-grid-header-cell-label')).find(
    (el) =>
      (el.textContent ?? '').replace(/\s+/g, ' ').trim().toLowerCase() === 'transaction number' &&
      el.getClientRects().length > 0
  );
  const input = label?.closest('.ui-grid-header-cell')?.querySelector<HTMLInputElement>('input.ui-grid-filter-input');
  if (!input) return { done: false, info: 'the Transaction Number box is not on the page.' };

  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, transactionNumber);
  input.dispatchEvent(new Event('input', { bubbles: true })); // tells AngularJS, which then filters the table
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return { done: true, info: '' };
}

// ---------------------------------------------------------------- helpers for steps that wait on the page

interface PollResult {
  done: boolean;
  /** When done: a detail for the log. When not done: what it is still waiting for. */
  info: string;
}

const NO_ANSWER = 'the page did not answer.';

/**
 * Runs `func` in the page every 300 ms until it says it's done or the step runs out of time.
 * Keeps working if the page reloads in between. `once` runs it a single time, for clicks that must not repeat.
 */
async function pollPage(
  tabId: number,
  func: (arg: string) => PollResult,
  arg: string,
  { once = false, maxMs = Infinity }: { once?: boolean; maxMs?: number } = {}
): Promise<PollResult> {
  const deadline = Math.min(stepDeadline, Date.now() + maxMs);
  let last: PollResult = { done: false, info: NO_ANSWER };
  do {
    try {
      const run = browser.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args: [arg] });
      // A page that shows an alert never answers, so don't wait for it longer than the step allows
      const results = await Promise.race([run, sleep(Math.max(1000, deadline - Date.now())).then(() => null)]);
      last = (results?.[0]?.result as PollResult | null | undefined) ?? last;
      if (last.done) return last;
    } catch {
      // The page is loading; try again
    }
    if (once) return last;
    await sleep(300);
  } while (Date.now() < deadline);
  return last;
}

/** recognizing_data: reads the "Payment Status" column once the table shows exactly this one row. */
function readPaymentStatusInPage(transactionNumber: string): PollResult {
  const clean = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
  const cell = Array.from(document.querySelectorAll<HTMLElement>('.ui-grid-row .ui-grid-cell-contents')).find(
    (el) => clean(el.textContent) === transactionNumber && el.getClientRects().length > 0
  );
  const row = cell?.closest<HTMLElement>('.ui-grid-row');
  if (!row) return { done: false, info: 'the row is not in the table.' };
  const rowCount = Array.from(row.parentElement!.children).filter((el) => el.matches('.ui-grid-row')).length;
  if (rowCount !== 1) return { done: false, info: 'the table shows ' + rowCount + ' rows instead of 1.' };

  // A heading and the cells below it share a class such as "ui-grid-coluiGrid-0009"
  const grid = row.closest('.ui-grid') ?? document;
  const heading = Array.from(grid.querySelectorAll('.ui-grid-header-cell-label')).find(
    (el) => clean(el.textContent).toLowerCase() === 'payment status'
  );
  const column = Array.from(heading?.closest('.ui-grid-header-cell')?.classList ?? []).find((name) =>
    name.startsWith('ui-grid-coluiGrid-')
  );
  if (!column) return { done: false, info: 'the Payment Status column is not in the table.' };
  const status = clean(row.querySelector('.' + CSS.escape(column))?.textContent);
  return status ? { done: true, info: status } : { done: false, info: 'the Payment Status is empty.' };
}

/** recognizing_data: clicks "View" once the table shows exactly one row, with exactly this transaction number. */
function openApplicationInPage(transactionNumber: string): PollResult {
  const cell = Array.from(document.querySelectorAll<HTMLElement>('.ui-grid-row .ui-grid-cell-contents')).find(
    (el) => (el.textContent ?? '').trim() === transactionNumber && el.getClientRects().length > 0
  );
  const row = cell?.closest<HTMLElement>('.ui-grid-row');
  if (!row) return { done: false, info: 'the row is not in the table.' };

  const rowCount = Array.from(row.parentElement!.children).filter((el) => el.matches('.ui-grid-row')).length;
  if (rowCount !== 1) return { done: false, info: 'the table shows ' + rowCount + ' rows instead of 1.' };

  const button = row.querySelector<HTMLButtonElement>('button.btn-grid[ng-click*="openLL97PaymentInfoForm"]');
  if (!button) return { done: false, info: 'the row has no View button.' };
  button.click();
  return { done: true, info: '' };
}

/** proceed_to_pay: clicks "Proceed To Pay", but only when the open form is this transaction number. */
function clickProceedToPayInPage(transactionNumber: string): PollResult {
  const formElement = document.getElementById('frmCP');
  const form = formElement && (window as any).angular?.element(formElement).scope()?.FormLLRObj;
  if (!form?.Name) return { done: false, info: 'the application has not loaded.' };
  if (form.Name !== transactionNumber) return { done: false, info: 'the open application is ' + form.Name + '.' };

  const oldWindow = Array.from(document.querySelectorAll<HTMLElement>('.modal-content')).some(
    (el) => el.getClientRects().length > 0 && /payment confirmation/i.test(el.querySelector('.modal-header')?.textContent ?? '')
  );
  if (oldWindow) return { done: false, info: 'a Payment Confirmation window is already open.' };

  const button = Array.from(document.querySelectorAll<HTMLButtonElement>('button[ng-click*="SaveSubmitFiling"]')).find(
    (el) => /proceed to pay/i.test(el.textContent ?? '') && el.getClientRects().length > 0
  );
  if (!button) return { done: false, info: 'the button is not on the page.' };
  if (button.disabled) return { done: false, info: 'the button is disabled.' };
  button.click();
  return { done: true, info: '$' + form.AmountDue };
}

/** payment_confirmation: finds "Pay Now" in the "Payment Confirmation" modal, and clicks it only when action is 'click'. */
function payNowInPage(action: string): PollResult {
  const clean = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
  const modals = Array.from(document.querySelectorAll<HTMLElement>('.modal-content')).filter(
    (el) => el.getClientRects().length > 0
  );
  const modal = modals.find((el) => /^payment confirmation$/i.test(clean(el.querySelector('.modal-header')?.textContent)));
  if (!modal) {
    const other = modals[0] ? clean(modals[0].innerText).slice(0, 200) : '';
    return { done: false, info: other ? 'another message is open: "' + other + '"' : 'no Payment Confirmation window opened.' };
  }

  const payNow = Array.from(modal.querySelectorAll('button')).find((el) => /^pay now$/i.test(clean(el.textContent)));
  if (!payNow || payNow.disabled) return { done: false, info: 'the window is open, but "Pay Now" is not available.' };
  if (action === 'click') payNow.click();
  return { done: true, info: clean(modal.textContent).match(/\$[\d,]+(\.\d{2})?/)?.[0] ?? 'not shown' };
}

/** enter_payment_details: true once the page, its background requests and its tabs are all ready. */
function paymentPageLoadedInPage(): PollResult {
  if (document.readyState !== 'complete') return { done: false, info: 'it is still loading.' };
  if ((window as any).jQuery?.active > 0) return { done: false, info: 'it is still waiting for data.' };
  // The page adds "ui-tabs-anchor" once its tabs work
  const tab = document.querySelector('a.ui-tabs-anchor[data-target="#credit-card"]');
  if (!tab) return { done: false, info: 'the Credit Card tab is not on the page.' };
  return { done: true, info: '' };
}

/** enter_payment_details: clicks the "Credit Card" tab. */
function clickCreditCardTabInPage(): PollResult {
  const tab = document.querySelector<HTMLAnchorElement>('a.ui-tabs-anchor[data-target="#credit-card"]');
  if (!tab || tab.getClientRects().length === 0) return { done: false, info: 'the tab is not visible.' };
  tab.click();
  return { done: true, info: '' };
}

/** enter_payment_details: true once the Credit Card section is showing. */
function creditCardTabOpenInPage(): PollResult {
  const section = document.querySelector('#credit-card');
  return section && section.getClientRects().length > 0
    ? { done: true, info: '' }
    : { done: false, info: 'the Credit Card section did not open.' };
}

/** enter_payment_details: fills in Billing Information. Nothing is checked here: that happens on the last page. */
function fillBillingInPage(billingJson: string): PollResult {
  const billing = JSON.parse(billingJson) as Record<string, string>;
  const value = (name: string) => (billing[name] ?? '').trim();
  const boxes: [label: string, id: string, value: string][] = [
    ['First Name', 'bill_to_forename_cc_entry', value('WXT_PAY_FIRST_NAME')],
    ['Last Name', 'bill_to_surname_cc_entry', value('WXT_PAY_LAST_NAME')],
    ['Address', 'bill_to_address_line1_cc_entry', value('WXT_PAY_ADDRESS1')],
    ['City', 'bill_to_address_city_cc_entry', value('WXT_PAY_CITY')],
    ['Postal Code', 'bill_to_address_postal_code_cc_entry', value('WXT_PAY_ZIP')],
    ['Phone', 'bill_to_phone_cc_entry', value('WXT_PAY_PHONE')],
    ['Email', 'bill_to_email_cc_entry', value('WXT_PAY_EMAIL')],
    ['Re-enter Email', 'email-confirmation', value('WXT_PAY_EMAIL')],
  ];
  const fire = (el: HTMLElement, ...events: string[]) =>
    events.forEach((name) => el.dispatchEvent(new Event(name, { bubbles: true })));

  const state = document.getElementById('bill_to_address_state_cc_entry') as HTMLSelectElement | null;
  const missing = boxes.filter(([, id]) => !document.getElementById(id)).map(([label]) => label);
  if (!state) missing.push('State');
  if (missing.length > 0) return { done: false, info: 'not on the page: ' + missing.join(', ') };

  for (const [, id, text] of boxes) {
    const input = document.getElementById(id) as HTMLInputElement;
    input.value = text;
    fire(input, 'input', 'change', 'focusout');
  }

  // State: by code (NY) or by name (New York). "chosen:updated" refreshes the styled dropdown on top of it
  const wanted = value('WXT_PAY_STATE').toLowerCase();
  const option = Array.from(state!.options).find((o) => o.value && [o.value, o.text.trim()].some((t) => t.toLowerCase() === wanted));
  if (option) {
    state!.value = option.value;
    fire(state!, 'change');
    (window as any).jQuery?.(state).trigger('chosen:updated');
  }
  return { done: true, info: '' };
}

/** payment_method_page: selects "Pay by credit card" once the page has loaded. */
function selectCreditCardInPage(): PollResult {
  if (document.readyState !== 'complete') return { done: false, info: 'the page is still loading.' };
  const radio = document.querySelector<HTMLInputElement>('#ctl00_MainContent_rbtnNewCreditCard');
  if (!radio) return { done: false, info: 'the option is not on the page.' };
  if (!radio.checked) radio.click();
  return radio.checked ? { done: true, info: '' } : { done: false, info: 'it did not stay selected.' };
}

/** payment_information_page: fills in the ZIP and card details. Nothing is checked here. */
function fillCardInPage(cardJson: string): PollResult {
  if (document.readyState !== 'complete') return { done: false, info: 'the page is still loading.' };
  const card = JSON.parse(cardJson) as Record<string, string>;
  const value = (name: string) => (card[name] ?? '').trim();
  const prefix = 'ctl00_MainContent_';
  const boxes: [label: string, id: string, value: string][] = [
    ['Zip', 'txtBillZip', value('WXT_PAY_ZIP')],
    ['Name on Card', 'txtCCCardName', value('WXT_PAY_CARD_NAME')],
    ['Card Number', 'txtCCCardNumber', value('WXT_PAY_CARD_NUMBER')],
    ['Expiration Month', 'lstCCExpMonth', value('WXT_PAY_CARD_EXP_MONTH').padStart(2, '0')], // 1 -> 01
    ['Expiration Year', 'lstCCExpYear', value('WXT_PAY_CARD_EXP_YEAR').slice(-2)], // 2029 -> 29
    ['CVV', 'txtCCCVV2', value('WXT_PAY_CARD_CVV')],
  ];

  const missing = boxes.filter(([, id]) => !document.getElementById(prefix + id)).map(([label]) => label);
  if (missing.length > 0) return { done: false, info: 'not on the page: ' + missing.join(', ') };

  for (const [, id, text] of boxes) {
    const box = document.getElementById(prefix + id) as HTMLInputElement | HTMLSelectElement;
    box.value = text;
    for (const name of ['input', 'change']) box.dispatchEvent(new Event(name, { bubbles: true }));
  }
  return { done: true, info: '' };
}

/** payment_information_page: true when a CAPTCHA is showing. */
function captchaShownInPage(): PollResult {
  const captcha = Array.from(document.querySelectorAll('#ctl00_MainContent_CaptchaRow, .g-recaptcha'));
  return { done: captcha.some((el) => el.getClientRects().length > 0), info: '' };
}

/** payment_review: ready once the page has loaded. Returns the total shown, e.g. "627.30 USD". */
function paymentReviewReadyInPage(): PollResult {
  if (document.readyState !== 'complete') return { done: false, info: 'the page is still loading.' };
  if (!document.querySelector('#ctl00_MainContent_btnNext[value="Pay Now"]')) {
    return { done: false, info: 'there is no "Pay Now" button.' };
  }
  const total = document.querySelector('#ctl00_MainContent_TotalAmountLabel')?.closest('[role="listitem"]')?.querySelector('.divliteral');
  return { done: true, info: (total?.textContent ?? '').replace(/\s+/g, ' ').trim() || 'not shown' };
}

/** payment_results: info is 'declined', 'succeeded', or what the page shows when it's neither. */
function readPaymentResultInPage(): PollResult {
  const clean = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
  if (document.readyState !== 'complete') return { done: false, info: 'the page is still loading.' };

  const error = clean(document.querySelector('#ctl00_ErrorDIV')?.textContent);
  const status = clean(document.querySelector('#ctl00_MainContent_PaymentStatusTR td:last-child')?.textContent);
  if (/payment was declined/i.test(error) || /^declined$/i.test(status)) return { done: true, info: 'declined' };
  if (!error && /^(approved|accepted|success|successful|succeeded|paid|complete|completed)$/i.test(status)) {
    return { done: true, info: 'succeeded' };
  }
  return { done: false, info: 'Payment Status "' + status + '" ' + error.slice(0, 200) };
}

/** Done when no Payment Confirmation window is showing. Clicks its "Cancel" if there is one. */
function closeOldConfirmationInPage(): PollResult {
  const old = Array.from(document.querySelectorAll<HTMLElement>('.modal-content')).find(
    (el) => el.getClientRects().length > 0 && /payment confirmation/i.test(el.querySelector('.modal-header')?.textContent ?? '')
  );
  if (!old) return { done: true, info: '' };
  Array.from(old.querySelectorAll('button')).find((el) => /^cancel$/i.test((el.textContent ?? '').trim()))?.click();
  return { done: false, info: 'the old Payment Confirmation window is still open.' };
}

/** Clicks one visible, enabled button. */
function clickOnceInPage(selector: string): PollResult {
  const button = document.querySelector<HTMLButtonElement | HTMLInputElement>(selector);
  if (!button || button.getClientRects().length === 0) return { done: false, info: 'the button is not on the page.' };
  if (button.disabled) return { done: false, info: 'the button is disabled.' };
  button.click();
  return { done: true, info: '' };
}
