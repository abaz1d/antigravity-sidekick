// Rules shared by the pages: which tab belongs to which page, which environment a connection points to,
// and what is worth picking up again on the Home screen. Pure functions, no DOM.

const CODE_KINDS = ['file', 'diff', 'commit', 'compare', 'search-editor'];

export const VIEW_TAB_KINDS = Object.freeze({
  explorer: CODE_KINDS,
  search: CODE_KINDS,
  git: CODE_KINDS,
  hosts: ['ssh', 'sftp'],
  vpn: ['vpn'],
  api: ['api'],
  db: ['db-table', 'db-query'],
  services: ['services'],
});

/** The open tab to show when a page is picked in the activity bar: the current one if it fits, else the last used. */
export function pickTabForView(tabs, activeKey, view) {
  const kinds = VIEW_TAB_KINDS[view];
  if (!kinds || !Array.isArray(tabs)) return null;
  const fits = tabs.filter((t) => kinds.includes(t.kind));
  if (!fits.length) return null;
  if (fits.some((t) => t.key === activeKey)) return activeKey;
  return fits.reduce((best, t) => ((t._lastUsed || 0) >= (best._lastUsed || 0) ? t : best)).key;
}

const ENV_WORDS = [
  ['production', new Set(['prod', 'production', 'prd'])],
  ['staging', new Set(['staging', 'stage', 'stg', 'uat'])],
  ['dev', new Set(['dev', 'development'])],
  ['local', new Set(['local', 'localhost'])],
];

export const ENV_LABEL = Object.freeze({ production: 'Production', staging: 'Staging', dev: 'Dev', local: 'Local' });

/** Environment named by whole words in the given texts ("prod-api" yes, "products" no). Production wins. */
export function envFromText(...texts) {
  const words = new Set(
    texts
      .flat()
      .filter(Boolean)
      .flatMap((t) => String(t).toLowerCase().split(/[^a-z0-9]+/)),
  );
  // "non-prod" / "pre-prod" are not production
  if (words.has('non') || words.has('pre')) words.delete('prod'), words.delete('production');
  return ENV_WORDS.find(([, set]) => [...set].some((w) => words.has(w)))?.[0] || '';
}

/** Hosts have no environment field: read it from the tags, then the group, then the label. */
export function envForHost(host) {
  if (!host) return '';
  return envFromText(host.tags || []) || envFromText(host.group) || envFromText(host.label);
}

function ipToInt(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
  if (!m || m.slice(1).some((n) => Number(n) > 255)) return null;
  return m.slice(1).reduce((acc, n) => acc * 256 + Number(n), 0);
}

/** IPv4 only: names and IPv6 return false. */
export function ipInCidr(ip, cidr) {
  const [base, bitsText] = String(cidr || '').split('/');
  const a = ipToInt(ip);
  const b = ipToInt(base);
  const bits = bitsText === undefined ? 32 : Number(bitsText);
  if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const size = 2 ** (32 - bits);
  return Math.floor(a / size) === Math.floor(b / size);
}

/** Saved hosts and databases reached through these split-tunnel routes (a full tunnel would match everything). */
export function targetsBehindRoutes(targets, cidrs) {
  const split = (cidrs || []).filter((c) => c && !/\/0$/.test(c));
  return (targets || []).filter((t) => split.some((c) => ipInCidr(t.address, c)));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** What was left open: uncommitted work, commits not pushed yet, and tasks still running. */
export function pickupItems({ repos = [], runningTasks = [] } = {}) {
  const out = [];
  for (const r of repos) {
    const n = r.git?.totalChanges || 0;
    const ahead = r.git?.ahead || 0;
    if (!n && !ahead) continue;
    const branch = r.git?.branch ? ` on ${r.git.branch}` : '';
    const name = r.name || String(r.workspace || '').split('/').pop();
    out.push({
      view: 'git',
      icon: 'source-control',
      title: n ? `${plural(n, 'uncommitted change')}${branch}` : `${plural(ahead, 'commit')} to push${branch}`,
      sub: n && ahead ? `${name}, ${plural(ahead, 'commit')} to push` : name,
      action: 'Review',
      weight: n ? 2 : 1,
    });
  }
  out.sort((a, b) => b.weight - a.weight);
  const top = out.slice(0, 3);
  if (runningTasks.length) {
    top.push({
      view: 'services',
      icon: 'server-process',
      title: `${plural(runningTasks.length, 'task')} running`,
      sub: runningTasks.slice(0, 4).join(', '),
      action: 'Open',
    });
  }
  return top;
}
