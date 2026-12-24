// Approval policy for terminal input coming from the agent. The decision is made by the user in the Sidekick UI;
// nothing the model passes in a tool call can approve its own command.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const AGENT_TERMINAL_MODES = ['smart', 'strict', 'free'];

// Characters that let one line run something else (chaining, redirection, substitution, history expansion).
const SHELL_META = /[;&|<>`$(){}\\!]/;
const GIT_FLAGS = new RegExp(
  '^(?:-s|-p|-b|-n|-\\d+|--|--short|--long|--branch|--stat|--shortstat|--numstat|--oneline|--graph|--all|--cached|--staged' +
    '|--name-only|--name-status|--porcelain|--patch|--decorate|--no-color|--no-patch|--abbrev-ref|--show-toplevel' +
    '|--verify|--max-count=\\d+|--since=[\\w.:-]+|--until=[\\w.:-]+|--author=[\\w.@-]+)$',
);
const GIT_BRANCH_FLAGS = new Set(['-a', '-r', '-v', '-vv', '--all', '--remotes', '--list', '--show-current']);

/**
 * True only for a short list of commands that cannot change anything. Deliberately strict: a false "no"
 * costs one click, a false "yes" runs something the user never saw.
 */
export function isReadOnlyCommand(command) {
  const cmd = String(command ?? '');
  if (!/^[\x20-\x7e]+$/.test(cmd) || SHELL_META.test(cmd)) return false;
  const [name, ...args] = cmd.trim().split(/ +/);
  if (name === 'echo') return /^(?:[^'"]|'[^']*'|"[^"]*")*$/.test(cmd);
  if (/['"]/.test(cmd)) return false; // quotes would hide a flag from the checks below
  if (name === 'ls') return true; // ls cannot execute anything, so globs like `ls src/*.js` are safe
  if (/[*?[\]]/.test(cmd)) return false; // a glob can expand into an option
  if (name === 'pwd' || name === 'whoami') return args.length === 0;
  if (name === 'which') return args.length > 0 && args.every((a) => /^[\w.+-]+$/.test(a));
  if (name !== 'git') return false;
  const [sub, ...rest] = args;
  if (sub === 'branch') return rest.every((a) => GIT_BRANCH_FLAGS.has(a));
  if (!['status', 'diff', 'log', 'show', 'rev-parse'].includes(sub)) return false;
  return rest.every((a) => !a.startsWith('-') || GIT_FLAGS.test(a));
}

export function isIdleShell(processTitle) {
  return /^-?(?:zsh|bash|sh|dash|fish|pwsh|powershell|cmd)(?:\.exe)?$/i.test(String(processTitle || ''));
}

/** Makes control and invisible characters visible, so the approval dialog shows exactly what will be typed. */
export function visibleCommand(text) {
  return String(text ?? '').replace(/(?!\n)[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => {
    if (c === '\r') return '⏎';
    const code = c.codePointAt(0);
    return code < 256 ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u{${code.toString(16)}}`;
  });
}

/**
 * Whether input may be typed without asking.
 * `complete`: a whole line followed by Enter. `clean`: the target is an idle shell with nothing half-typed.
 */
export function evaluateAgentInput({ mode, kind = 'local', command, complete, clean, remembered = false }) {
  if (command === '\x03') return { allow: true, canRemember: false };
  if (mode === 'free' && kind === 'local') return { allow: true, canRemember: false };
  const effective = mode === 'strict' ? 'strict' : 'smart';
  if (complete && clean) {
    if (effective === 'smart' && isReadOnlyCommand(command)) return { allow: true, canRemember: false };
    if (effective === 'smart' && kind === 'local' && remembered) return { allow: true, canRemember: false };
  }
  return { allow: false, canRemember: effective === 'smart' && kind === 'local' && complete && clean };
}

/** "Always allow" choices: exact command in an exact directory, grouped by project. */
export class AllowRules {
  constructor(file) {
    this.file = file;
  }

  #read() {
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf-8'));
      return data && typeof data.projects === 'object' && data.projects ? data.projects : {};
    } catch {
      return {};
    }
  }

  #write(projects) {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify({ projects }, null, 2), { mode: 0o600 });
  }

  has(project, cwd, command) {
    return (this.#read()[project] || []).some((r) => r.cwd === cwd && r.command === command);
  }

  add(project, cwd, command) {
    if (this.has(project, cwd, command)) return;
    const projects = this.#read();
    projects[project] = [...(projects[project] || []), { cwd, command }].slice(-200);
    this.#write(projects);
  }

  count() {
    return Object.values(this.#read()).reduce((n, list) => n + list.length, 0);
  }

  clear() {
    this.#write({});
  }
}

/** Holds agent requests until the user answers in the UI. */
export class ApprovalBroker {
  constructor({ timeoutMs = 50_000, noViewerMs = 12_000, hasViewer = () => true, onChange = () => {} } = {}) {
    this.timeoutMs = timeoutMs;
    this.noViewerMs = Math.min(noViewerMs, timeoutMs);
    this.hasViewer = hasViewer;
    this.onChange = onChange;
    this.pending = new Map();
  }

  list() {
    return [...this.pending.values()].map((p) => p.info);
  }

  /** Resolves to 'once' or 'always'; rejects with a message meant for the agent. */
  request(details, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(new Error('The request was cancelled.'));
    if (this.pending.size >= 20) return Promise.reject(new Error('Too many commands are already waiting for approval.'));
    const info = { ...details, id: randomBytes(8).toString('hex'), createdAt: Date.now() };
    return new Promise((resolve, reject) => {
      const finish = (error, decision) => {
        if (!this.pending.delete(info.id)) return;
        clearTimeout(timer);
        clearTimeout(viewerTimer);
        signal?.removeEventListener('abort', onAbort);
        this.onChange(this.list());
        if (error) reject(new Error(error));
        else resolve(decision);
      };
      const onAbort = () => finish('The request was cancelled.');
      const timer = setTimeout(
        () => finish('Not run: the user did not answer the approval dialog in Sidekick in time. Ask before trying again.'),
        this.timeoutMs,
      );
      const viewerTimer = setTimeout(() => {
        if (!this.hasViewer()) {
          finish('Not run: this command needs approval and the Sidekick panel is not open. Ask the user to open it (/sk).');
        }
      }, this.noViewerMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(info.id, { info, finish });
      this.onChange(this.list());
    });
  }

  decide(id, decision) {
    const entry = this.pending.get(id);
    if (!entry) return false;
    if (decision === 'once' || (decision === 'always' && entry.info.canRemember)) entry.finish(null, decision);
    else if (decision === 'reject') entry.finish('Not run: the user rejected this command. Do not retry it unless they ask.');
    else return false;
    return true;
  }

  disposeAll() {
    for (const entry of [...this.pending.values()]) entry.finish('Not run: Sidekick is restarting.');
  }
}
