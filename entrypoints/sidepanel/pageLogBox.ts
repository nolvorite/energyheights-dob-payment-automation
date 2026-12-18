import { browser } from 'wxt/browser';
import { checkImportDataPage } from './scraperChecks';

export interface PageLogLine {
  message: string;
  /** True once the row this line belongs to is completed: shown green and bold. */
  done: boolean;
}

/** Shows these lines in a fixed box at the top right of a DOB NOW tab (by default the Submit Local Law 97 Payment one). */
export async function showPageLogBox(lines: PageLogLine[], tabId?: number): Promise<void> {
  const target = tabId ?? (await checkImportDataPage()).tabId;
  if (target === null) return;
  try {
    await browser.scripting.executeScript({ target: { tabId: target }, func: drawLogBoxInPage, args: [lines] });
  } catch {
    // The page may be reloading; the next log line draws the box again.
  }
}

/** Runs inside the DOB NOW page, so it can't use anything defined outside this function. */
function drawLogBoxInPage(lines: PageLogLine[]): void {
  let box = document.getElementById('ll97-log-box');
  if (!box) {
    box = document.createElement('div');
    box.id = 'll97-log-box';
    document.body.appendChild(box);
  }
  box.style.cssText =
    'position:fixed;top:16px;right:16px;z-index:2147483647;width:360px;max-width:calc(100vw - 32px);' +
    'box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;background:#f8fafc;' +
    'color:#1e293b;font:12px/1.5 Consolas,monospace;text-align:left;overflow-wrap:anywhere;' +
    'box-shadow:0 4px 16px rgba(0,0,0,.35);pointer-events:none;'; // pointer-events: clicks go through to the page

  box.replaceChildren(
    ...lines.map((line) => {
      const row = document.createElement('div');
      row.textContent = line.message;
      if (line.done) row.style.cssText = 'color:#16a34a;font-weight:bold;';
      return row;
    })
  );
}
