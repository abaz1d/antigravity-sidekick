#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_EXIT, sendCliIpcRequest } from '../src/terminal_ipc.mjs';

export { CLI_EXIT };

const __filename = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = resolve(dirname(__filename), '..');

function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf-8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function formatHelp() {
  return `Usage: sidekick <command> [options]

Commands:
  terminal run      Open a tab in Sidekick Terminal Drawer and run a command or task
  terminal list     List active Sidekick terminal sessions
  terminal close    Close terminal tab(s) by session ID, title, or --all
  terminal batch    Open multiple terminal tabs from a JSON file in one IPC call

Run "sidekick terminal <subcommand> --help" for command options.
Exit codes: 0 = success, 1 = invalid arguments or action failed, 2 = Sidekick server not running.
`;
}

export function formatTerminalHelp(sub = '') {
  if (sub === 'run') {
    return `Usage: sidekick terminal run --workspace <abs-path> [options]

Options:
  -w, --workspace <path>  Active workspace root path (required)
  --cwd <dir>             Working directory inside workspace (default: workspace root)
  --title <label>         Custom tab title (e.g. "auth-service")
  --cmd <command>         Shell command to run (mutually exclusive with --task)
  --task <task-name>      Workspace task from package.json, Makefile, etc.
  --replace               Close existing tab(s) with the same title in workspace first
  --no-focus              Open/update tab without focusing the Terminal Drawer
  --json                  Output structured JSON
  -h, --help              Show this help
`;
  }
  if (sub === 'list') {
    return `Usage: sidekick terminal list [--workspace <abs-path>] [--json]

Options:
  -w, --workspace <path>  Filter sessions belonging to workspace
  --json                  Output structured JSON
  -h, --help              Show this help
`;
  }
  if (sub === 'close') {
    return `Usage: sidekick terminal close (--session <id> | --title <label> | --all) [options]

Options:
  --session <id>          Close a specific session ID
  --title <label>         Close tab(s) matching title
  --all                   Close all tabs (scoped to --workspace if provided)
  -w, --workspace <path>  Scope --title / --all / --session check to workspace
  --json                  Output structured JSON
  -h, --help              Show this help
`;
  }
  if (sub === 'batch') {
    return `Usage: sidekick terminal batch --workspace <abs-path> --file <json-or-dash> [options]

Options:
  -w, --workspace <path>  Active workspace root path (required)
  -f, --file <path>       JSON file (or "-" for stdin) containing array or { tabs: [...] }
  --replace               Default --replace=true for entries that omit replace
  --no-focus              Default focus=false for entries that omit focus
  --json                  Output structured JSON
  -h, --help              Show this help
`;
  }
  return formatHelp();
}

function takeValue(argv, idx, flagName, inlineVal) {
  if (inlineVal !== undefined) return { value: inlineVal, nextIndex: idx };
  if (idx + 1 >= argv.length) {
    throw new Error(`Missing value for ${flagName}.`);
  }
  return { value: argv[idx + 1], nextIndex: idx + 1 };
}

export function parseCliArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.length === 0) {
    return { kind: 'help', subcommand: '' };
  }

  // Handle top-level --help / --version before command routing
  const first = args[0];
  if (first === '-h' || first === '--help') return { kind: 'help', subcommand: '' };
  if (first === '-v' || first === '--version') return { kind: 'version' };

  if (first !== 'terminal') {
    throw new Error(`Unknown command "${first}". Expected "terminal".`);
  }

  const sub = args[1] || '';
  if (!sub || sub === '-h' || sub === '--help') {
    return { kind: 'help', subcommand: '' };
  }
  if (!['run', 'list', 'close', 'batch'].includes(sub)) {
    throw new Error(`Unknown terminal subcommand "${sub}". Expected run, list, close, or batch.`);
  }

  const opts = {
    kind: 'terminal',
    action: sub,
    workspace: '',
    cwd: '',
    title: '',
    cmd: '',
    task: '',
    sessionId: '',
    file: '',
    all: false,
    replace: false,
    focusDrawer: true,
    json: false,
    help: false,
  };

  for (let i = 2; i < args.length; i++) {
    const raw = String(args[i]);
    if (raw === '-h' || raw === '--help') {
      opts.help = true;
      return opts;
    }
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = eq !== -1 ? raw.slice(0, eq) : raw;
    const inlineVal = eq !== -1 ? raw.slice(eq + 1) : undefined;

    if (flag === '--workspace' || flag === '-w') {
      const taken = takeValue(args, i, flag, inlineVal);
      opts.workspace = taken.value;
      i = taken.nextIndex;
    } else if (flag === '--cwd') {
      const taken = takeValue(args, i, flag, inlineVal);
      opts.cwd = taken.value;
      i = taken.nextIndex;
    } else if (flag === '--title') {
      const taken = takeValue(args, i, flag, inlineVal);
      opts.title = taken.value;
      i = taken.nextIndex;
    } else if (flag === '--cmd' || flag === '--command') {
      const taken = takeValue(args, i, flag, inlineVal);
      opts.cmd = taken.value;
      i = taken.nextIndex;
    } else if (flag === '--task') {
      const taken = takeValue(args, i, flag, inlineVal);
      opts.task = taken.value;
      i = taken.nextIndex;
    } else if (flag === '--session' || flag === '--session-id') {
      const taken = takeValue(args, i, flag, inlineVal);
      opts.sessionId = taken.value;
      i = taken.nextIndex;
    } else if (flag === '--file' || flag === '-f') {
      const taken = takeValue(args, i, flag, inlineVal);
      opts.file = taken.value;
      i = taken.nextIndex;
    } else if (flag === '--all') {
      opts.all = true;
    } else if (flag === '--replace') {
      opts.replace = true;
    } else if (flag === '--no-focus') {
      opts.focusDrawer = false;
    } else if (flag === '--focus') {
      opts.focusDrawer = true;
    } else if (flag === '--json') {
      opts.json = true;
    } else {
      throw new Error(`Unknown option "${raw}" for "terminal ${sub}".`);
    }
  }

  if (sub === 'run') {
    if (!opts.workspace.trim()) throw new Error('--workspace is required for "terminal run".');
    if (opts.cmd.trim() && opts.task.trim()) throw new Error('Specify either --cmd or --task, not both.');
    if (!opts.cmd.trim() && !opts.task.trim()) throw new Error('Either --cmd or --task is required for "terminal run".');
  } else if (sub === 'close') {
    const count = [Boolean(opts.sessionId.trim()), Boolean(opts.title.trim()), opts.all].filter(Boolean).length;
    if (count !== 1) {
      throw new Error('Specify exactly one of --session, --title, or --all for "terminal close".');
    }
  } else if (sub === 'batch') {
    if (!opts.workspace.trim()) throw new Error('--workspace is required for "terminal batch".');
    if (!opts.file.trim()) throw new Error('--file is required for "terminal batch".');
  }

  return opts;
}

function loadBatchSpec(filePath, opts, readStdinFn) {
  const rawText = filePath === '-' ? readStdinFn() : readFileSync(resolve(filePath), 'utf-8');
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid batch JSON (${filePath}): ${err.message}`);
  }
  const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.tabs) ? parsed.tabs : null;
  if (!items || items.length === 0) {
    throw new Error('Batch JSON must be a non-empty array or an object with a non-empty "tabs" array.');
  }
  const topReplace = typeof parsed?.replace === 'boolean' ? parsed.replace : opts.replace;
  const topFocus =
    opts.focusDrawer === false
      ? false
      : typeof parsed?.focusDrawer === 'boolean'
        ? parsed.focusDrawer
        : typeof parsed?.focus === 'boolean'
          ? parsed.focus
          : true;

  return {
    tabs: items,
    replace: topReplace,
    focusDrawer: topFocus,
  };
}

function formatListText(res) {
  const sessions = Array.isArray(res?.sessions) ? res.sessions : [];
  if (sessions.length === 0) {
    return 'No active terminal sessions.';
  }
  const lines = sessions.map((s) => {
    const pid = s.pid ?? '-';
    const status = s.status || (s.alive ? 'running' : 'exited');
    const title = s.title || s.processTitle || 'shell';
    return `${s.sessionId}\t${status}\tpid=${pid}\t${title}\t${s.cwd || ''}`;
  });
  return lines.join('\n');
}

export async function runCli(
  argv = process.argv.slice(2),
  {
    stdout = process.stdout,
    stderr = process.stderr,
    ipcDir = '',
    env = process.env,
    sendRequest = sendCliIpcRequest,
    readStdin = () => readFileSync(0, 'utf-8'),
  } = {},
) {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    stderr.write(`Error: ${err?.message || err}\n`);
    return CLI_EXIT.ERROR;
  }

  if (parsed.kind === 'help') {
    stdout.write(formatTerminalHelp(parsed.subcommand));
    return CLI_EXIT.OK;
  }
  if (parsed.kind === 'version') {
    stdout.write(`${readPackageVersion()}\n`);
    return CLI_EXIT.OK;
  }
  if (parsed.help) {
    stdout.write(formatTerminalHelp(parsed.action));
    return CLI_EXIT.OK;
  }

  const workspaceAbs = parsed.workspace ? resolve(parsed.workspace) : '';

  let payload;
  try {
    if (parsed.action === 'run') {
      payload = {
        action: 'run',
        workspace: workspaceAbs,
        ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
        ...(parsed.title ? { title: parsed.title } : {}),
        ...(parsed.cmd ? { command: parsed.cmd } : {}),
        ...(parsed.task ? { task: parsed.task } : {}),
        replace: parsed.replace,
        focusDrawer: parsed.focusDrawer,
      };
    } else if (parsed.action === 'list') {
      payload = {
        action: 'list',
        ...(workspaceAbs ? { workspace: workspaceAbs } : {}),
      };
    } else if (parsed.action === 'close') {
      payload = {
        action: 'close',
        ...(parsed.sessionId ? { sessionId: parsed.sessionId.trim() } : {}),
        ...(parsed.title ? { title: parsed.title.trim() } : {}),
        ...(parsed.all ? { all: true } : {}),
        ...(workspaceAbs ? { workspace: workspaceAbs } : {}),
      };
    } else if (parsed.action === 'batch') {
      const batch = loadBatchSpec(parsed.file, parsed, readStdin);
      payload = {
        action: 'batch',
        workspace: workspaceAbs,
        tabs: batch.tabs,
        replace: batch.replace,
        focusDrawer: batch.focusDrawer,
      };
    }
  } catch (err) {
    stderr.write(`Error: ${err?.message || err}\n`);
    return CLI_EXIT.ERROR;
  }

  try {
    const res = await sendRequest(payload, { ipcDir, env, workspace: workspaceAbs });
    if (parsed.json) {
      stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (parsed.action === 'list') {
      stdout.write(`${formatListText(res)}\n`);
    } else if (parsed.action === 'run') {
      const replacedNote = res.replacedSessionIds?.length ? ` (replaced ${res.replacedSessionIds.length})` : '';
      stdout.write(`${res.sessionId} ${res.title} (${res.cwd})${replacedNote}\n`);
    } else if (parsed.action === 'batch') {
      const lines = (res.tabs || []).map((t) => `${t.sessionId} ${t.title} (${t.cwd})`);
      stdout.write(`${lines.join('\n')}\n`);
    } else if (parsed.action === 'close') {
      stdout.write(`Closed ${res.closedCount ?? 0} terminal session(s).\n`);
    }
    return CLI_EXIT.OK;
  } catch (err) {
    stderr.write(`Error: ${err?.message || err}\n`);
    return err?.exitCode === CLI_EXIT.UNAVAILABLE ? CLI_EXIT.UNAVAILABLE : CLI_EXIT.ERROR;
  }
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(__filename);
  } catch {
    return resolve(process.argv[1]) === __filename;
  }
}

if (isEntrypoint()) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
