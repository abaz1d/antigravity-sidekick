// "Report on GitHub": a prefilled new-issue page the user reviews and submits. Nothing is sent from here and no
// token is needed. The tracker may be public, so paths, names, hosts and secrets are redacted first.

export const ISSUE_REPO = 'abaz1d/antigravity-sidekick';
const MAX_URL = 7000; // GitHub rejects much longer prefilled URLs

const FILE_EXT = 'go|mjs|cjs|js|jsx|ts|tsx|svelte|vue|dart|php|py|rb|rs|java|kt|swift|c|h|cpp|cs|sql|json|jsonl|yaml|yml|toml|env|ini|conf|md|txt|csv|html|css|scss|sh|log|pem|key|pdf|docx|xlsx|pptx|png|jpg|jpeg|svg|zip';
const HOST_TLD = 'com|net|org|id|io|dev|app|online|site|cloud|tech|xyz|info|biz|local|lan|internal';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function redact(text, names = []) {
  let out = String(text ?? '')
    // a highlighting breadcrumb quotes the source line
    .replace(/(\(\d+ chars\)):.*$/gm, '$1')
    .replace(/-----BEGIN [^-]+-----[\s\S]*?(-----END [^-]+-----|$)/g, '<key>')
    .replace(/\b(bearer|basic)\s+[\w.+/=-]{8,}/gi, '$1 <redacted>')
    .replace(/\b([\w-]*(?:password|passwd|pwd|token|secret|api[_-]?key|authorization)[\w-]*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi, '$1<redacted>')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'()<>]+?(?=(?::\d+:\d+)?(?:[\s"'()<>]|$))/gi, '<url>')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)*/g, '<user@host>')
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '<ip>')
    .replace(/(?:~|\b[A-Za-z]:|(?<![\w<])\/(?:Users|home|var|private|tmp|opt|etc|srv|root|Volumes))[\\/][^\s"'():]*/g, '<path>')
    .replace(new RegExp(`(?:[\\w.-]+/)*[\\w.-]*\\.(${FILE_EXT})\\b`, 'gi'), '<file>.$1')
    .replace(/(?<![\w<])(?:[\w.-]+\/){2,}[\w.-]*/g, '<path>')
    .replace(new RegExp(`\\b(?:[a-z0-9-]+\\.)+(?:${HOST_TLD})\\b`, 'gi'), '<host>')
    .replace(/\b(?=[\w-]*\d)[\w-]{32,}\b/g, '<token>');
  const own = [...new Set(names.filter((n) => typeof n === 'string' && n.trim().length >= 4 && !/^sidekick$/i.test(n)))].sort((a, b) => b.length - a.length);
  for (const name of own) out = out.replace(new RegExp(`(?<![\\w-])${escapeRe(name)}(?![\\w-])`, 'gi'), '<name>');
  return out;
}

export function buildIssueUrl({ title, reason = '', details = '', version = '', platform = '', names = [] }, repo = ISSUE_REPO) {
  const head = redact(title, names).slice(0, 150);
  const why = redact(reason, names).slice(0, 600);
  let trace = redact(details, names).replace(/```/g, "'''");
  const make = (t) => {
    const body = `**What happened**\n${why}\n\n**What I was doing**\n\n\n**Environment**\nSidekick ${version || 'unknown'} · ${platform || 'unknown'}\n\n**Details** (redacted automatically, please check before submitting)\n\`\`\`\n${t}\n\`\`\``;
    return `https://github.com/${repo}/issues/new?${new URLSearchParams({ title: head, body })}`;
  };
  let url = make(trace);
  while (url.length > MAX_URL && trace.length) {
    trace = trace.slice(0, Math.max(0, trace.length - Math.ceil((url.length - MAX_URL) / 2) - 40));
    url = make(`${trace}\n… (truncated)`);
  }
  return url;
}
