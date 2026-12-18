// EnergidashGPT: type what you want changed in the extension, Claude Code edits the code,
// every change is committed to git and logged in PROMPT-HISTORY.md, and `npm run dev` is restarted.
// Started by PROMPTER.bat (or the EnergidashGPT shortcut) in the project folder.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------- settings

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const KEY_FILE = path.join(ROOT, 'prompt-cli.key');
const STATE_DIR = path.join(ROOT, '.prompt-cli');
const DEV_LOG = path.join(STATE_DIR, 'dev.log');
const RUNNING_FILE = path.join(STATE_DIR, 'running.pid'); // tells BILLING.bat that EnergidashGPT is open
const RESTART_FILE = path.join(STATE_DIR, 'restart-dev'); // BILLING.bat creates this after saving .env
const HISTORY_FILE = path.join(ROOT, 'PROMPT-HISTORY.md');
const RULES_FILE = 'tools/prompt-cli-rules.md';

/** Most one prompt may spend, in US dollars. Claude stops when it reaches this. */
const MAX_BUDGET_USD = 2;
/** Model alias (haiku, sonnet, opus) or full name. "model haiku" is cheaper for small changes. */
let MODEL = process.env.PROMPT_CLI_MODEL || 'sonnet';
/** Files that need a full restart of `npm run dev` (and maybe `npm install`) when they change. */
const RESTART_FILES = ['package.json', 'package-lock.json', 'wxt.config.ts', 'web-ext.config.ts', '.env', 'tsconfig.json'];

const IS_WIN = process.platform === 'win32';

// ---------------------------------------------------------------- output helpers

const paint = (code) => (s) => `\x1b[${code}m${s}\x1b[0m`;
const c = {
  dim: paint('2'),
  bold: paint('1'),
  red: paint('31'),
  green: paint('32'),
  yellow: paint('33'),
  magenta: paint('35'),
  cyan: paint('36'),
  gray: paint('90'),
};
const ACCENT = c.magenta;
// Windows Terminal (WT_SESSION) and other modern terminals draw these; the old console window gets plain ASCII.
const FANCY = !IS_WIN || Boolean(process.env.WT_SESSION || process.env.TERM_PROGRAM);
const SPIN = FANCY ? ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] : ['|', '/', '-', '\\'];
const ICON = FANCY
  ? { ok: '✔', fail: '✖', warn: '▲', dot: '●', arrow: '❯', file: '›' }
  : { ok: 'OK', fail: 'X', warn: '!', dot: '*', arrow: '>', file: '-' };
const TOOL_ICON = { Read: '📄', Edit: '✏️', MultiEdit: '✏️', Write: '📝', Bash: '⚙️', PowerShell: '⚙️', Grep: '🔍', Glob: '🔍', TodoWrite: '📋' };

const width = () => Math.max(40, Math.min((process.stdout.columns || 80) - 2, 100));
const visible = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

function wrap(text, max) {
  const out = [];
  for (const para of text.split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      if (line && visible(line + ' ' + word).length > max) {
        out.push(line);
        line = word;
      } else line = line ? line + ' ' + word : word;
    }
    out.push(line);
  }
  return out;
}

/** A rounded box with an optional title, e.g. around Claude's reply. */
function box(title, body, color = ACCENT) {
  const w = width();
  const [tl, tr, bl, br, h, v] = FANCY ? ['╭', '╮', '╰', '╯', '─', '│'] : ['+', '+', '+', '+', '-', '|'];
  const head = title ? `${h} ${title} ` : '';
  const lines = [color(tl + head + h.repeat(Math.max(0, w - 2 - head.length)) + tr)];
  for (const l of wrap(body, w - 4)) lines.push(color(v) + ' ' + l + ' '.repeat(Math.max(0, w - 3 - visible(l).length)) + color(v));
  lines.push(color(bl + h.repeat(w - 2) + br));
  return lines.join('\n');
}

const rule = (label = '') => {
  const h = FANCY ? '─' : '-';
  return c.gray(h.repeat(2) + (label ? ` ${label} ` : '') + h.repeat(Math.max(0, width() - label.length - 4)));
};

let rl = null;
let busy = false;

// ---- spinner shown while Claude works
let spinner = null;
function spinnerLine() {
  const secs = Math.round((Date.now() - spinner.start) / 1000);
  return `${ACCENT(SPIN[spinner.frame % SPIN.length])} ${spinner.label} ${c.gray('· ' + secs + 's · Ctrl+C to stop')}`;
}
function startSpinner(label) {
  spinner = { label, start: Date.now(), frame: 0 };
  spinner.timer = setInterval(() => {
    spinner.frame++;
    readline.cursorTo(process.stdout, 0);
    readline.clearLine(process.stdout, 0);
    process.stdout.write(spinnerLine());
  }, 100);
}
function stopSpinner() {
  if (!spinner) return;
  clearInterval(spinner.timer);
  spinner = null;
  readline.cursorTo(process.stdout, 0);
  readline.clearLine(process.stdout, 0);
}

/** Prints a line without breaking what the user is typing, or the spinner. */
function say(text = '') {
  if (spinner) {
    readline.cursorTo(process.stdout, 0);
    readline.clearLine(process.stdout, 0);
    process.stdout.write(text + '\n' + spinnerLine());
  } else if (rl && !busy) {
    readline.clearLine(process.stdout, 0);
    readline.cursorTo(process.stdout, 0);
    process.stdout.write(text + '\n');
    rl.prompt(true);
  } else {
    process.stdout.write(text + '\n');
  }
}

function git(args) {
  return spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (IS_WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}

// ---------------------------------------------------------------- npm run dev

let dev = null;
/** On: npm run dev is stopped and started again after every prompt that changed files. */
let autoRestart = true;

function startDev() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const log = fs.createWriteStream(DEV_LOG, { flags: 'w' });
  say(c.gray(`${ICON.dot} dev  starting npm run dev ...`));
  // Runs hidden, with no window of its own. Ctrl+C is read by this CLI (see rl.on('SIGINT')), so it never reaches npm.
  dev = spawn('npm run dev', { cwd: ROOT, shell: true, windowsHide: true });
  const me = dev;
  let announced = false;
  const onData = (buf) => {
    const text = buf.toString();
    log.write(text);
    for (const line of text.split(/\r?\n/)) {
      const plain = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
      if (!plain) continue;
      if (/\b(error|failed)\b|✖/i.test(plain)) say(c.red(`${ICON.dot} dev  `) + plain);
      else if (!announced && /opened browser|started dev server|ready/i.test(plain)) {
        announced = true;
        say(c.green(`${ICON.dot} dev  `) + c.gray(plain));
      }
    }
  };
  dev.stdout.on('data', onData);
  dev.stderr.on('data', onData);
  dev.on('exit', (code) => {
    log.end();
    if (dev === me) {
      dev = null;
      say(c.yellow(`${ICON.warn} dev  npm run dev stopped (code ${code}). Type "restart" to start it again, or "log" to see why.`));
    }
  });
}

async function stopDev() {
  if (!dev) return;
  const old = dev;
  dev = null; // so its exit isn't reported as a crash
  const exited = new Promise((r) => old.once('exit', r));
  killTree(old);
  await Promise.race([exited, new Promise((r) => setTimeout(r, 4000))]);
}

async function restartDev() {
  await stopDev();
  startDev();
  say(c.gray(`${ICON.dot} The extension reloads in Chrome by itself a few seconds after npm run dev is ready.`));
}

function showDevLog() {
  if (!fs.existsSync(DEV_LOG)) return say('No dev log yet.');
  const lines = fs.readFileSync(DEV_LOG, 'utf8').replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
  say(rule('last 30 lines of npm run dev'));
  say(lines.slice(-30).join('\n'));
}

// ---------------------------------------------------------------- git and history

function ensureGitIdentity() {
  if (!git(['config', 'user.email']).stdout.trim()) git(['config', 'user.email', 'prompt-cli@localhost']);
  if (!git(['config', 'user.name']).stdout.trim()) git(['config', 'user.name', 'Prompt CLI']);
}

/** Files changed since the last commit, e.g. ["entrypoints/sidepanel/App.vue"]. */
function changedFiles() {
  return git(['status', '--porcelain'])
    .stdout.split(/\r?\n/)
    .filter(Boolean)
    .map((l) => l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop());
}

function commitAll(subject, body = '') {
  git(['add', '-A']);
  const args = ['commit', '-q', '-m', subject];
  if (body) args.push('-m', body);
  const r = git(args);
  if (r.status !== 0 && !/nothing to commit/i.test(r.stdout + r.stderr)) {
    say(c.red('git commit failed: ' + (r.stderr || r.stdout).trim()));
    return null;
  }
  return git(['rev-parse', '--short', 'HEAD']).stdout.trim();
}

function historyEntries() {
  if (!fs.existsSync(HISTORY_FILE)) return [];
  return fs.readFileSync(HISTORY_FILE, 'utf8').split(/\n(?=## )/).filter((e) => e.startsWith('## '));
}

function appendHistory(entry) {
  if (!fs.existsSync(HISTORY_FILE)) {
    fs.writeFileSync(HISTORY_FILE, '# Prompt history\n\nEvery prompt sent from EnergidashGPT, newest at the bottom.\n\n');
  }
  fs.appendFileSync(HISTORY_FILE, entry.trimEnd() + '\n\n');
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function showHistory() {
  const entries = historyEntries();
  if (!entries.length) return say('No prompts yet.');
  for (const e of entries.slice(-5)) {
    const [head, ...rest] = e.trim().split('\n');
    const prompt = rest.filter((l) => l.startsWith('> ')).map((l) => l.slice(2)).join(' ');
    const files = (rest.find((l) => l.startsWith('**Files changed:**')) || '').replace('**Files changed:** ', '').replace(/`/g, '');
    const cost = (rest.find((l) => l.startsWith('**Cost:**')) || '').replace('**Cost:** ', '');
    say('\n' + ACCENT(head.replace(/^## /, '')) + (cost ? c.gray('  ' + cost) : ''));
    say('  ' + (prompt || c.gray(rest.filter(Boolean).join(' '))).slice(0, width() - 4));
    if (files) say(c.gray('  files: ' + files.slice(0, width() - 11)));
  }
  say(c.gray(`\n(last ${Math.min(5, entries.length)} of ${entries.length} · full list in PROMPT-HISTORY.md)`));
}

// ---------------------------------------------------------------- Claude

let sessionId = null;
let sessionCost = 0;
let claude = null;

function quote(s) {
  return `"${s}"`;
}

/** Runs one prompt through Claude Code. Resolves with { ok, summary, cost }. */
function runClaude(prompt) {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', 'acceptEdits',
    '--append-system-prompt-file', RULES_FILE,
    '--max-budget-usd', String(MAX_BUDGET_USD),
    '--allowedTools',
    quote('Bash(npm run compile)'), quote('Bash(npm run build)'),
    quote('Bash(git status*)'), quote('Bash(git diff*)'), quote('Bash(git log*)'),
    '--disallowedTools',
    quote('Read(./prompt-cli.key)'), quote('Bash(git commit*)'), quote('Bash(git push*)'),
    quote('Bash(git reset*)'), quote('Bash(git checkout*)'), quote('Bash(npm run dev*)'),
  ];
  if (MODEL) args.push('--model', MODEL);
  if (sessionId) args.push('--resume', sessionId);

  return new Promise((resolve) => {
    // The prompt goes in through stdin, so quotes, & and % in it can't break the command line.
    claude = spawn(['claude', ...args].join(' '), { cwd: ROOT, shell: true, env: process.env, windowsHide: true });
    claude.stdin.end(prompt);

    let buffer = '';
    let result = null;
    // Claude's last message is its summary, shown in a box at the end, so each text waits for the next event.
    let pendingText = '';
    const flushText = () => {
      if (pendingText) say('\n' + wrap(pendingText, width() - 2).map((l) => '  ' + c.cyan(l)).join('\n') + '\n');
      pendingText = '';
    };
    const handleLine = (line) => {
      if (!line.trim()) return;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return say(c.red(line));
      }
      if (ev.session_id) sessionId = ev.session_id;
      if (ev.type === 'assistant') {
        for (const block of ev.message?.content ?? []) {
          if (block.type === 'text' && block.text.trim()) {
            flushText();
            pendingText = block.text.trim();
          }
          if (block.type === 'tool_use') {
            flushText();
            const i = block.input ?? {};
            const detail = i.file_path ? path.relative(ROOT, i.file_path) : i.command || i.pattern || i.description || '';
            const icon = FANCY ? TOOL_ICON[block.name] || '🔧' : '-';
            say(`  ${icon}  ${c.bold(block.name.padEnd(6))} ${c.gray(String(detail).slice(0, width() - 16))}`);
          }
        }
      }
      if (ev.type === 'result') {
        result = ev;
        if (pendingText && pendingText !== String(ev.result ?? '').trim()) flushText();
        pendingText = '';
      }
    };
    claude.stdout.on('data', (buf) => {
      buffer += buf.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      lines.forEach(handleLine);
    });
    claude.stderr.on('data', (buf) => say(c.red(buf.toString().trimEnd())));
    claude.on('exit', (code) => {
      if (buffer) handleLine(buffer);
      flushText();
      stopSpinner();
      claude = null;
      const cost = Number(result?.total_cost_usd) || 0;
      sessionCost += cost;
      const ok = Boolean(result) && !result.is_error && code === 0;
      const summary = typeof result?.result === 'string' ? result.result.trim() : '';
      if (summary) say('\n' + box('Claude', summary));
      if (!result) say(c.red(`\n${ICON.fail} Claude Code stopped without an answer (exit code ${code}).`));
      else if (!ok) say(c.yellow(`\n${ICON.warn} Claude Code ended early: ${result.subtype || 'error'}.`));
      resolve({ ok, summary, cost, stopReason: result?.subtype || `exit ${code}` });
    });
  });
}

// ---------------------------------------------------------------- commands

async function handlePrompt(prompt) {
  ensureGitIdentity();
  // Keep hand edits apart from Claude's, so "undo" only takes back Claude's.
  if (changedFiles().length) commitAll('Manual changes (saved before a prompt)');

  say('');
  startSpinner(`${c.bold(MODEL)} is working${sessionId ? c.gray(' (same conversation)') : ''}`);
  const { ok, summary, cost, stopReason } = await runClaude(prompt);

  const files = changedFiles();
  const number = historyEntries().length + 1;
  appendHistory(
    [
      `## ${stamp()} · Prompt ${number}`,
      '',
      '**Prompt:**',
      '',
      prompt.split(/\r?\n/).map((l) => '> ' + l).join('\n'),
      '',
      `**Files changed:** ${files.length ? files.map((f) => '`' + f + '`').join(', ') : 'none'}`,
      '',
      `**Claude's reply:** ${summary || (ok ? '(no reply)' : 'Stopped: ' + stopReason)}`,
      '',
      `**Cost:** $${cost.toFixed(2)}`,
    ].join('\n')
  );

  const title = prompt.replace(/\s+/g, ' ').slice(0, 68);
  const hash = commitAll(files.length ? `AI: ${title}` : `Note: ${title}`, prompt);

  say('');
  if (files.length) {
    say(c.green(`${ICON.ok} Changed ${files.length} file${files.length > 1 ? 's' : ''}`));
    for (const f of files) say(`  ${c.gray(ICON.file)} ${f}`);
    if (hash) say(c.gray(`  saved as ${c.yellow(hash)} · type ${c.bold('undo')} to take it back`));
  } else {
    say(c.gray(`${ICON.dot} No files were changed.`));
  }
  say(c.gray(`  ${MODEL} · $${cost.toFixed(2)} this prompt`));

  if (files.length) {
    if (files.some((f) => f === 'package.json' || f === 'package-lock.json')) {
      say(c.gray(`${ICON.dot} package.json changed, running npm install ...`));
      spawnSync('npm install', { cwd: ROOT, shell: true, stdio: 'inherit' });
    }
    if (autoRestart || files.some((f) => RESTART_FILES.includes(f))) {
      say(c.gray(`${ICON.dot} restarting npm run dev so the change loads ...`));
      await restartDev();
    } else {
      say(c.gray(`${ICON.dot} The extension reloads in Chrome by itself.`));
    }
  }
}

/** Takes back the most recent prompt's changes that haven't been undone yet. Keeps PROMPT-HISTORY.md. */
async function undo() {
  const log = git(['log', '-n', '100', '--format=%h%x09%s']).stdout.split(/\r?\n/).filter(Boolean);
  const undone = new Set(log.map((l) => l.split('\t')[1]?.match(/^Undo: ([0-9a-f]+)/)?.[1]).filter(Boolean));
  const target = log.map((l) => l.split('\t')).find(([h, s]) => s?.startsWith('AI: ') && !undone.has(h));
  if (!target) return say('Nothing to undo: no change made from a prompt was found.');
  const [hash, subject] = target;

  ensureGitIdentity();
  if (changedFiles().length) commitAll('Manual changes (saved before undo)');
  const r = git(['revert', '--no-commit', hash]);
  if (r.status !== 0) {
    git(['revert', '--abort']);
    return say(c.red(`Could not undo ${hash}: later changes touch the same lines. Nothing was changed.`));
  }
  git(['checkout', 'HEAD', '--', 'PROMPT-HISTORY.md']); // keep the history as it is
  appendHistory(`## ${stamp()} · Undo\n\nTook back commit \`${hash}\` (${subject.slice(4)}).`);
  commitAll(`Undo: ${hash} ${subject.slice(4)}`);
  say(c.green(`${ICON.ok} Took back: `) + subject.slice(4));
  await restartDev();
}

function help() {
  const cmds = [
    ['undo', "take back the last prompt's changes"],
    ['history', 'show the last 5 prompts'],
    ['new', 'start a fresh conversation with Claude'],
    ['model haiku|sonnet|opus', `which Claude model to use (now ${MODEL})`],
    ['restart', 'restart npm run dev'],
    ['log', 'show the last lines from npm run dev'],
    ['autorestart on|off', `restart npm run dev after each change (now ${autoRestart ? 'on' : 'off'})`],
    ['help', 'show this list'],
    ['exit', 'stop everything and close'],
  ];
  say('');
  say(c.bold('Type what you want changed in the extension and press Enter.'));
  say(c.gray('Claude edits the code, the change is saved in git and PROMPT-HISTORY.md, and the extension reloads in Chrome.'));
  say(c.gray('First time only: in Chrome open chrome://extensions, turn on Developer mode, click "Load unpacked"'));
  say(c.gray('and pick the .output\\chrome-mv3-dev folder inside this project.'));
  say(c.gray('Follow-ups continue the same conversation. For several lines, put """ on its own line before and after.'));
  say('');
  for (const [name, what] of cmds) say(`  ${c.cyan(name.padEnd(24))} ${c.gray(what)}`);
}

// ---------------------------------------------------------------- start

async function ask(question) {
  const tmp = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((r) => tmp.question(question, r));
  tmp.close();
  return answer.trim();
}

async function setUpKey() {
  let key = fs.existsSync(KEY_FILE) ? fs.readFileSync(KEY_FILE, 'utf8').trim() : '';
  if (!key) {
    say('No Anthropic API key found (prompt-cli.key).');
    key = await ask('Paste the API key and press Enter, or just press Enter to use a Claude login instead: ');
    if (key) {
      fs.writeFileSync(KEY_FILE, key + '\n');
      say(c.gray('Saved to prompt-cli.key (kept out of git).'));
    }
  }
  if (key) process.env.ANTHROPIC_API_KEY = key;
}

/** Restarts npm run dev when BILLING.bat asks for it (after it saved new details to .env). */
function watchForRestartRequests() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(RUNNING_FILE, String(process.pid));
  fs.rmSync(RESTART_FILE, { force: true });
  setInterval(async () => {
    if (!fs.existsSync(RESTART_FILE)) return;
    fs.rmSync(RESTART_FILE, { force: true });
    say(c.green(`${ICON.ok} Billing details were updated in .env.`) + c.gray(' Restarting npm run dev so the extension gets them ...'));
    await restartDev();
  }, 1000).unref();
}

async function shutdown() {
  fs.rmSync(RUNNING_FILE, { force: true });
  if (claude) killTree(claude);
  await stopDev();
  stopSpinner();
  say(c.gray('Stopped. Bye.'));
  process.exit(0);
}

const APP_TITLE = 'EnergidashGPT';
/** npm and Claude Code rename the window while they run, so the title is set back every second. */
function keepTitle() {
  const set = () => {
    process.title = APP_TITLE;
    process.stdout.write(`\x1b]0;${APP_TITLE}\x07`);
  };
  set();
  setInterval(set, 1000).unref();
}

async function main() {
  process.chdir(ROOT);
  keepTitle();
  say('');
  say(box('', `${c.bold('EnergidashGPT')}\n${c.gray('Change the Chrome extension by describing what you want.')}\n\n${c.gray('folder')}  ${ROOT}\n${c.gray('model')}   ${MODEL}`));

  if (git(['rev-parse', '--is-inside-work-tree']).status !== 0) {
    say(c.red('This folder is not a git repository, so changes could not be undone. Run "git init" first.'));
    process.exit(1);
  }
  await setUpKey();
  startDev();
  watchForRestartRequests();
  help();

  rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '\n' + ACCENT(c.bold(ICON.arrow)) + ' ' });
  let multi = null;

  process.on('SIGINT', () => {
    if (claude) killTree(claude);
  });
  rl.on('SIGINT', () => {
    if (claude) {
      say(c.yellow(`\n${ICON.warn} Stopping Claude ...`));
      killTree(claude);
    } else shutdown();
  });

  rl.on('line', async (raw) => {
    if (busy) return;
    const line = raw.trimEnd();

    if (multi !== null) {
      if (line.trim() === '"""') {
        const text = multi.join('\n').trim();
        multi = null;
        if (text) await run(() => handlePrompt(text));
        else rl.prompt();
      } else multi.push(raw);
      return;
    }

    const cmd = line.trim();
    const lower = cmd.toLowerCase();
    if (!cmd) return rl.prompt();
    if (cmd === '"""') {
      multi = [];
      say(c.gray('Write the prompt, then """ on its own line to send it.'));
      return;
    }
    if (lower === 'exit' || lower === 'quit') return shutdown();
    if (lower === 'help') return help();
    if (lower === 'history') return showHistory();
    if (lower === 'log') return showDevLog();
    if (lower === 'new') {
      sessionId = null;
      return say('Next prompt starts a fresh conversation.');
    }
    if (/^model \S+$/.test(lower)) {
      MODEL = cmd.split(/\s+/)[1];
      return say(`Using ${MODEL} from the next prompt.`);
    }
    if (lower === 'restart') return run(restartDev);
    if (lower === 'undo') return run(undo);
    if (lower === 'autorestart on' || lower === 'autorestart off') {
      autoRestart = lower.endsWith('on');
      return say(`Auto-restart is ${autoRestart ? 'on' : 'off'}.`);
    }
    await run(() => handlePrompt(cmd));
  });

  async function run(task) {
    busy = true; // lines typed now are ignored; readline keeps reading keys so Ctrl+C still comes here
    try {
      await task();
    } catch (err) {
      stopSpinner();
      process.stdout.write(c.red(`${ICON.fail} Error: ` + (err?.message || err)) + '\n');
    } finally {
      busy = false;
      rl.prompt();
    }
  }

  rl.on('close', shutdown);
  rl.prompt();
}

main();
