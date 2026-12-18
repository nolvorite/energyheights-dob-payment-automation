// EnergidashGPT Billing: asks for the billing and card details one at a time, checks each one,
// writes them to .env as double-quoted values, and asks EnergidashGPT to restart `npm run dev`
// so the extension picks them up. Started by BILLING.bat.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = path.join(ROOT, '.env');
const STATE_DIR = path.join(ROOT, '.prompt-cli');
const RUNNING_FILE = path.join(STATE_DIR, 'running.pid'); // written by EnergidashGPT while it runs
const RESTART_FILE = path.join(STATE_DIR, 'restart-dev'); // EnergidashGPT restarts npm run dev when this appears
const IS_WIN = process.platform === 'win32';

// ---------------------------------------------------------------- look (same as EnergidashGPT)

const paint = (code) => (s) => `\x1b[${code}m${s}\x1b[0m`;
const c = { bold: paint('1'), red: paint('31'), green: paint('32'), yellow: paint('33'), magenta: paint('35'), cyan: paint('36'), gray: paint('90') };
const ACCENT = c.magenta;
const FANCY = !IS_WIN || Boolean(process.env.WT_SESSION || process.env.TERM_PROGRAM);
const ICON = FANCY
  ? { ok: '✔', fail: '✖', warn: '▲', dot: '●', arrow: '❯', bullet: '•' }
  : { ok: 'OK', fail: 'X', warn: '!', dot: '*', arrow: '>', bullet: '*' };
const width = () => Math.max(40, Math.min((process.stdout.columns || 80) - 2, 100));
const visible = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

function box(title, lines, color = ACCENT) {
  const w = width();
  const [tl, tr, bl, br, h, v] = FANCY ? ['╭', '╮', '╰', '╯', '─', '│'] : ['+', '+', '+', '+', '-', '|'];
  const head = title ? `${h} ${title} ` : '';
  const out = [color(tl + head + h.repeat(Math.max(0, w - 2 - head.length)) + tr)];
  for (const l of lines) out.push(color(v) + ' ' + l + ' '.repeat(Math.max(0, w - 3 - visible(l).length)) + color(v));
  out.push(color(bl + h.repeat(w - 2) + br));
  return out.join('\n');
}
const say = (s = '') => process.stdout.write(s + '\n');

const APP_TITLE = 'EnergidashGPT Billing';
process.title = APP_TITLE;
process.stdout.write(`\x1b]0;${APP_TITLE}\x07`);

// ---------------------------------------------------------------- checks

const US_STATES = 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR VI GU AS MP'.split(' ');

/** Characters that .env can't hold safely inside double quotes: Vite's loader would expand $, and \ " ` and line breaks break the quoting. */
function unsafe(v) {
  return /["\\$`\r\n]/.test(v) ? 'It can\'t contain " \\ $ or ` characters.' : '';
}

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

const isAmex = (number) => /^3[47]/.test(number);

/** Each field: how to ask, how to clean what's typed, and what makes it valid. `check` returns an error message or ''. */
const FIELDS = [
  { section: 'Billing details', note: 'Filled into the CityPay "Billing Information" form.' },
  {
    key: 'WXT_PAY_FIRST_NAME', label: 'First name', hint: 'e.g. Jane',
    clean: (v) => v.trim().replace(/\s+/g, ' '),
    check: (v) => (!v ? 'Enter a first name.' : v.length > 50 ? 'Use 50 characters or fewer.' : !/^[\p{L}][\p{L} .'-]*$/u.test(v) ? 'Use letters, spaces, . \' or - only.' : ''),
  },
  {
    key: 'WXT_PAY_LAST_NAME', label: 'Last name', hint: 'e.g. Doe',
    clean: (v) => v.trim().replace(/\s+/g, ' '),
    check: (v) => (!v ? 'Enter a last name.' : v.length > 50 ? 'Use 50 characters or fewer.' : !/^[\p{L}][\p{L} .'-]*$/u.test(v) ? 'Use letters, spaces, . \' or - only.' : ''),
  },
  {
    key: 'WXT_PAY_EMAIL', label: 'Email', hint: 'where the payment receipt goes, e.g. billing@example.com',
    clean: (v) => v.trim(),
    check: (v) => (/^[^\s@"\\$`]+@[^\s@"\\$`]+\.[A-Za-z]{2,}$/.test(v) ? '' : 'Enter a valid email address.'),
  },
  {
    key: 'WXT_PAY_PHONE', label: 'Phone', hint: '10-digit US number; spaces, dashes and brackets are removed',
    clean: (v) => {
      const d = v.replace(/\D/g, '');
      return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
    },
    check: (v) => (/^\d{10}$/.test(v) ? '' : 'Enter a 10-digit phone number, e.g. 212 555 0199.'),
  },
  {
    key: 'WXT_PAY_ADDRESS1', label: 'Street address', hint: 'e.g. 100 Main St',
    clean: (v) => v.trim().replace(/\s+/g, ' '),
    check: (v) => (!v ? 'Enter a street address.' : v.length > 100 ? 'Use 100 characters or fewer.' : unsafe(v)),
  },
  {
    key: 'WXT_PAY_CITY', label: 'City', hint: 'e.g. New York',
    clean: (v) => v.trim().replace(/\s+/g, ' '),
    check: (v) => (!v ? 'Enter a city.' : v.length > 50 ? 'Use 50 characters or fewer.' : !/^[\p{L}][\p{L} .'-]*$/u.test(v) ? 'Use letters, spaces, . \' or - only.' : ''),
  },
  {
    key: 'WXT_PAY_STATE', label: 'State', hint: '2-letter code, e.g. NY',
    clean: (v) => v.trim().toUpperCase(),
    check: (v) => (US_STATES.includes(v) ? '' : 'Enter a 2-letter US state code, e.g. NY or NJ.'),
  },
  {
    key: 'WXT_PAY_ZIP', label: 'ZIP code', hint: '5 digits, e.g. 10001 (also used on the card page)',
    clean: (v) => v.trim(),
    check: (v) => (/^\d{5}(-\d{4})?$/.test(v) ? '' : 'Enter a 5-digit ZIP code, e.g. 10001.'),
  },
  { section: 'Card details', note: 'Filled into the card page. Typing is hidden for the CVV.' },
  {
    key: 'WXT_PAY_CARD_NAME', label: 'Name on card', hint: 'exactly as printed on the card',
    clean: (v) => v.trim().replace(/\s+/g, ' '),
    check: (v) => (!v ? 'Enter the name on the card.' : v.length > 50 ? 'Use 50 characters or fewer.' : !/^[\p{L}][\p{L} .'-]*$/u.test(v) ? 'Use letters, spaces, . \' or - only.' : ''),
  },
  {
    key: 'WXT_PAY_CARD_NUMBER', label: 'Card number', hint: 'spaces and dashes are removed',
    clean: (v) => v.replace(/[\s-]/g, ''),
    check: (v) => (!/^\d{13,19}$/.test(v) ? 'Enter 13 to 19 digits.' : !luhn(v) ? 'That number doesn\'t look right. Check it for a typo.' : ''),
  },
  {
    key: 'WXT_PAY_CARD_EXP_MONTH', label: 'Expiry month', hint: '1 to 12',
    clean: (v) => (/^\d{1,2}$/.test(v.trim()) ? v.trim().padStart(2, '0') : v.trim()),
    check: (v) => (/^(0[1-9]|1[0-2])$/.test(v) ? '' : 'Enter a month from 1 to 12.'),
  },
  {
    key: 'WXT_PAY_CARD_EXP_YEAR', label: 'Expiry year', hint: 'e.g. 2029 (29 also works)',
    clean: (v) => (/^\d{2}$/.test(v.trim()) ? '20' + v.trim() : v.trim()),
    check: (v, all) => {
      if (!/^\d{4}$/.test(v)) return 'Enter a year like 2029.';
      const now = new Date();
      const year = Number(v);
      if (year > now.getFullYear() + 20) return 'That year is too far ahead.';
      const month = Number(all.WXT_PAY_CARD_EXP_MONTH || 12);
      if (year < now.getFullYear() || (year === now.getFullYear() && month < now.getMonth() + 1)) return 'This card has expired.';
      return '';
    },
  },
  {
    key: 'WXT_PAY_CARD_CVV', label: 'CVV', hint: '3 digits on the back (4 on the front for Amex)', secret: 'cvv',
    clean: (v) => v.trim(),
    check: (v, all) => {
      const len = isAmex(all.WXT_PAY_CARD_NUMBER || '') ? 4 : 3;
      return new RegExp(`^\\d{${len}}$`).test(v) ? '' : `Enter the ${len}-digit CVV.`;
    },
  },
].map((f) => ({ ...f, check: f.check ?? (() => '') }));

const KEYS = FIELDS.filter((f) => f.key).map((f) => f.key);

/** What to show for a value: CVVs as •••, everything else as it is. */
function shown(field, value) {
  if (!value) return c.gray('(empty)');
  if (field.secret === 'cvv') return ICON.bullet.repeat(value.length);
  return value;
}

// ---------------------------------------------------------------- .env

function parseEnv(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    const q = v[0];
    if ((q === '"' || q === "'") && v.lastIndexOf(q) > 0) v = v.slice(1, v.lastIndexOf(q));
    else v = v.replace(/\s+#.*$/, '');
    values[m[1]] = v;
  }
  return values;
}

/** Replaces the lines for these keys (or adds them at the end), leaving every other line as it was. */
function writeEnv(updates) {
  const text = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text ? text.split(/\r?\n/) : [];
  const done = new Set();
  const out = lines.map((line) => {
    const m = line.match(/^\s*(?:export\s+)?([\w.-]+)\s*=/);
    if (m && m[1] in updates) {
      done.add(m[1]);
      return `${m[1]}="${updates[m[1]]}"`;
    }
    return line;
  });
  const missing = Object.keys(updates).filter((k) => !done.has(k));
  if (missing.length) {
    while (out.length && out[out.length - 1] === '') out.pop();
    out.push('', '# Billing and card details (edited with BILLING.bat)', ...missing.map((k) => `${k}="${updates[k]}"`));
  }
  // Write to a temporary file first, so .env is never left half-written.
  const tmp = ENV_FILE + '.tmp';
  fs.writeFileSync(tmp, out.join(eol).replace(new RegExp(`(${eol})*$`), '') + eol);
  fs.renameSync(tmp, ENV_FILE);
}

// ---------------------------------------------------------------- input

readline.emitKeypressEvents(process.stdin);

/** Reads one line. With `hidden`, shows • for each character instead of the character. */
function ask(question, hidden = false) {
  return new Promise((resolve) => {
    process.stdout.write(question);
    let text = '';
    const raw = process.stdin.isTTY;
    if (raw) process.stdin.setRawMode(true);
    process.stdin.resume();
    const done = (value) => {
      process.stdin.off('keypress', onKey);
      if (raw) process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write('\n');
      resolve(value);
    };
    const onKey = (str, key = {}) => {
      if (key.ctrl && key.name === 'c') {
        process.stdout.write('\n');
        say(c.gray('Stopped. Nothing was saved.'));
        process.exit(0);
      }
      if (key.name === 'return' || key.name === 'enter') return done(text);
      if (key.name === 'backspace') {
        if (text) {
          text = text.slice(0, -1);
          process.stdout.write('\b \b');
        }
        return;
      }
      if (str && !key.ctrl && !key.meta && str >= ' ') {
        text += str;
        process.stdout.write(hidden ? ICON.bullet : str);
      }
    };
    process.stdin.on('keypress', onKey);
  });
}

// ---------------------------------------------------------------- run

function isEnergidashRunning() {
  try {
    const pid = Number(fs.readFileSync(RUNNING_FILE, 'utf8'));
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const current = fs.existsSync(ENV_FILE) ? parseEnv(fs.readFileSync(ENV_FILE, 'utf8')) : {};
  say('');
  say(box('', [
    c.bold(APP_TITLE),
    c.gray('Update the billing and card details the payment automation uses.'),
    '',
    c.gray('Press Enter to keep the current value. Ctrl+C quits without saving.'),
  ]));

  const values = {};
  for (const field of FIELDS) {
    if (field.section) {
      say('\n' + ACCENT(c.bold(field.section)) + c.gray('  ' + field.note));
      continue;
    }
    const old = current[field.key] ?? '';
    for (;;) {
      say(`  ${c.gray(field.hint)}${old ? c.gray(' · now ') + shown(field, old) : ''}`);
      const typed = await ask(`  ${ACCENT(ICON.arrow)} ${c.bold(field.label)}: `, Boolean(field.secret));
      const value = typed.trim() === '' ? old : field.clean(typed);
      const error = (value === old && !old ? 'This one is required.' : '') || field.check(value, values) || unsafe(value);
      if (!error) {
        values[field.key] = value;
        break;
      }
      say(c.red(`    ${ICON.fail} ${error}`));
    }
  }

  // Review
  const changed = KEYS.filter((k) => values[k] !== (current[k] ?? ''));
  say('');
  say(box('Review', FIELDS.filter((f) => f.key).map((f) => {
    const mark = changed.includes(f.key) ? c.yellow('changed') : c.gray('same');
    return `${f.label.padEnd(14)} ${shown(f, values[f.key])}`.padEnd(48) + '  ' + mark;
  })));
  if (!changed.length) {
    say(c.gray(`\n${ICON.dot} Nothing changed, so .env was left as it is.`));
    return;
  }
  const answer = (await ask(`\n${ACCENT(ICON.arrow)} Save ${changed.length} change${changed.length > 1 ? 's' : ''} to .env? (y/n): `)).trim().toLowerCase();
  if (answer !== 'y' && answer !== 'yes') {
    say(c.gray(`${ICON.dot} Not saved. .env was left as it is.`));
    return;
  }

  writeEnv(Object.fromEntries(KEYS.map((k) => [k, values[k]])));
  say(c.green(`${ICON.ok} Saved to .env`));

  // .env is only read when npm run dev starts, so it has to restart.
  if (isEnergidashRunning()) {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(RESTART_FILE, String(Date.now()));
    say(c.gray(`${ICON.dot} Asked EnergidashGPT to restart npm run dev. The extension reloads by itself once it's ready.`));
  } else {
    say(c.yellow(`${ICON.warn} EnergidashGPT isn't open. The new details load the next time you open it.`));
  }
}

main().catch((err) => {
  say(c.red(`${ICON.fail} ${err?.message || err}`));
  process.exitCode = 1;
});
