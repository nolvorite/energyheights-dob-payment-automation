@echo off
setlocal
echo Patching 4-second Proceed-to-Pay check for div.alert.alert-info.portal-fonts Notification...
node -e "const fs=require('fs');const s=fs.readFileSync(process.argv[1],'utf8');const m='//__NODE_'+'START__';eval(s.slice(s.indexOf(m)+m.length));" "%~f0"
set EXITCODE=%ERRORLEVEL%
if %EXITCODE% NEQ 0 (
  echo Script failed with error code %EXITCODE%.
)
pause
exit /b %EXITCODE%

//__NODE_START__
const fs = require('fs');
const path = require('path');

const runnerPath = path.join('entrypoints', 'sidepanel', 'paymentQueueRunner.ts');
if (!fs.existsSync(runnerPath)) {
  console.error('ERROR: Missing ' + runnerPath);
  process.exit(1);
}

let src = fs.readFileSync(runnerPath, 'utf8');
const hasCRLF = src.includes('\r\n');
let norm = hasCRLF ? src.replace(/\r\n/g, '\n') : src;
let changed = false;

// 1. Add checkProceedNotificationAlert() helper right before waitForNewPaymentDetailsTab()
const helperAnchor = 'async function waitForNewPaymentDetailsTab(';
const helperFn = `async function checkProceedNotificationAlert(
  tabId: number
): Promise<{ found: boolean; message: string }> {
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        const isVisible = (el: HTMLElement) => {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) return false;
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
        };

        const alerts = Array.from(
          document.querySelectorAll<HTMLElement>('div.alert.alert-info.portal-fonts')
        );
        for (const el of alerts) {
          if (!isVisible(el)) continue;
          const txt = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (txt.toLowerCase().includes('notification')) {
            return { found: true, message: txt.slice(0, 300) };
          }
        }
        return { found: false, message: '' };
      },
    });
    return (
      (results?.[0]?.result as { found: boolean; message: string } | undefined) ?? {
        found: false,
        message: '',
      }
    );
  } catch {
    return { found: false, message: '' };
  }
}

async function interruptibleSleep(ms: number, shouldInterrupt: () => boolean): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (shouldInterrupt()) return;
    await sleep(Math.min(400, deadline - Date.now()));
  }
}

`;

if (!norm.includes('async function checkProceedNotificationAlert(') && norm.includes(helperAnchor)) {
  norm = norm.replace(helperAnchor, helperFn + helperAnchor);
  changed = true;
  console.log('[OK] Added checkProceedNotificationAlert() for div.alert.alert-info.portal-fonts');
}

// 2. Track notificationSkippedTx alongside manuallySkippedTx
const skipListAnchor = '  const manuallySkippedTx: string[] = [];';
if (norm.includes(skipListAnchor) && !norm.includes('const notificationSkippedTx:')) {
  norm = norm.replace(
    skipListAnchor,
    skipListAnchor + '\n  const notificationSkippedTx: Array<{ tx: string; message: string }> = [];'
  );
  changed = true;
  console.log('[OK] Added notificationSkippedTx tracker for end-of-queue summary');
}

// 3. Replace the block between Proceed to Pay click log and Confirmed Pay Now log
const startMarker = `        callbacks.onLog('Clicked "Proceed to Pay" for ', tx, '.`;
const endMarker = `        callbacks.onLog('Confirmed "Pay Now" modal for ', tx, '. Waiting for Payment Details tab...', 'info');`;

const startIdx = norm.indexOf(startMarker);
const endIdx = norm.indexOf(endMarker);

if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
  const replacement = `        callbacks.onLog(
          'Clicked "Proceed to Pay" for ',
          tx,
          '. Waiting 4s to check for Notification alert...',
          'info'
        );

        await interruptibleSleep(4000, shouldInterrupt);
        checkManualSkip();
        if (callbacks.shouldStop()) break;

        const alertCheck = await checkProceedNotificationAlert(gridTabId);
        checkManualSkip();
        if (callbacks.shouldStop()) break;

        if (alertCheck.found) {
          const notifMsg = alertCheck.message || 'Notification alert detected (not ready to pay).';
          callbacks.onItemResult(tx, 'failed', 'Notification: ' + notifMsg);
          callbacks.onSound('failure');
          callbacks.onLog(
            'Notification detected on ',
            tx,
            ' (not ready to pay, skipping): ' + notifMsg,
            'error'
          );
          skippedTx.push(tx);
          notificationSkippedTx.push({ tx, message: notifMsg });
          await dismissNotificationModalIfPresent(gridTabId);
          await returnToGridTab(gridTabId, null, {
            windowId: gridWindowId,
            lastUrl: lastGridUrl,
            preferHistoryBack: true,
          });
          continue;
        }

        const beforeTabs = await browser.tabs.query({});
        const existingTabIds = new Set<number>(
          beforeTabs.map((t) => t.id).filter((id): id is number => typeof id === 'number')
        );

        callbacks.onLog('No Notification alert on ', tx, '. Waiting for Payment Confirmation ("Pay Now")...', 'info');
        const payNowModalRes = await waitForAndClickButtonByText(
          gridTabId,
          'pay now',
          shouldInterrupt,
          'payment confirmation'
        );
        checkManualSkip();
        if (callbacks.shouldStop()) break;
        if (!payNowModalRes.clicked) {
          // One final check in case the Notification alert appeared late
          const lateAlert = await checkProceedNotificationAlert(gridTabId);
          if (lateAlert.found) {
            const notifMsg = lateAlert.message || 'Notification alert detected (not ready to pay).';
            callbacks.onItemResult(tx, 'failed', 'Notification: ' + notifMsg);
            callbacks.onSound('failure');
            callbacks.onLog(
              'Notification detected on ',
              tx,
              ' (not ready to pay, skipping): ' + notifMsg,
              'error'
            );
            skippedTx.push(tx);
            notificationSkippedTx.push({ tx, message: notifMsg });
            await dismissNotificationModalIfPresent(gridTabId);
            await returnToGridTab(gridTabId, null, {
              windowId: gridWindowId,
              lastUrl: lastGridUrl,
              preferHistoryBack: true,
            });
            continue;
          }
          callbacks.onLog('Timed out waiting for Payment Confirmation modal ("Pay Now") on ', tx, '.', 'error');
          break;
        }
`;
  norm = norm.slice(0, startIdx) + replacement + norm.slice(endIdx);
  changed = true;
  console.log('[OK] Replaced Proceed-to-Pay wait with 4s check for div.alert.alert-info.portal-fonts Notification');
} else {
  console.log('[WARN] Could not locate Proceed-to-Pay -> Confirmed Pay Now block in paymentQueueRunner.ts');
}

// 4. Focus the new Payment Details tab once opened
const payTabOpenedLog = `        callbacks.onLog('Payment Details tab opened for ', tx, '. Selecting Credit Card tab...', 'info');`;
if (norm.includes(payTabOpenedLog) && !norm.includes('await browser.tabs.update(payTabId, { active: true });')) {
  norm = norm.replace(
    payTabOpenedLog,
    `        try {\n          await browser.tabs.update(payTabId, { active: true });\n        } catch {}\n` + payTabOpenedLog
  );
  changed = true;
  console.log('[OK] Added explicit tab focus when switching to Payment Details tab');
}

// 5. Include notification-skipped items in the final end-of-queue console summary
const oldFinally = `  } finally {
    callbacks.clearSkipCurrent();
    if (manuallySkippedTx.length > 0) {
      callbacks.onLog(
        'Queue ended. Manually skipped ' + manuallySkippedTx.length + ' item(s) (marked complete):',
        undefined,
        '',
        'info'
      );
      for (const skippedId of manuallySkippedTx) {
        callbacks.onLog('- Skipped: ', skippedId, ' (marked complete)', 'info');
      }
    } else {
      callbacks.onLog('Queue ended. No items were manually skipped.', undefined, '', 'info');
    }
  }`;

const newFinally = `  } finally {
    callbacks.clearSkipCurrent();
    callbacks.onLog(
      'Queue ended. Notification-skipped: ' +
        notificationSkippedTx.length +
        ', Manually skipped: ' +
        manuallySkippedTx.length +
        '.',
      undefined,
      '',
      'info'
    );
    if (notificationSkippedTx.length > 0) {
      callbacks.onLog('Items skipped due to Notification (not ready to pay):', undefined, '', 'error');
      for (const item of notificationSkippedTx) {
        callbacks.onLog('- Not ready: ', item.tx, ' — ' + item.message, 'error');
      }
    }
    if (manuallySkippedTx.length > 0) {
      callbacks.onLog('Items manually skipped (marked complete):', undefined, '', 'info');
      for (const skippedId of manuallySkippedTx) {
        callbacks.onLog('- Skipped: ', skippedId, ' (marked complete)', 'info');
      }
    }
  }`;

if (norm.includes(oldFinally)) {
  norm = norm.replace(oldFinally, newFinally);
  changed = true;
  console.log('[OK] Updated end-of-queue summary to list notification-skipped and manually skipped items');
}

if (changed) {
  fs.writeFileSync(runnerPath, hasCRLF ? norm.replace(/\n/g, '\r\n') : norm, 'utf8');
  console.log('[SAVED] ' + runnerPath);
}

console.log('Done! Reload the extension in Chrome.');