import { DEFAULT_DATA_DIR } from './shared.mjs';
import { TunnelStore } from './vpn.mjs';

function parseArgs(argv) {
  let dataDir = DEFAULT_DATA_DIR;
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length);
    } else {
      positional.push(arg);
    }
  }
  return {
    dataDir,
    action: positional[0] || 'status',
    tunnelId: positional[1] || '',
  };
}

async function main() {
  const { dataDir, action, tunnelId } = parseArgs(process.argv.slice(2));
  const store = new TunnelStore(dataDir);
  if (action === 'toggle' || action === 'start' || action === 'stop') {
    await store.controlTunnel({ id: tunnelId, mode: action, synchronous: true });
    return;
  }
  const snap = await store.getSnapshot();
  process.stdout.write(`${JSON.stringify(snap)}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
