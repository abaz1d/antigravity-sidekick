// The heavy viewers (Monaco, pdf.js, docx-preview, jszip) live outside dist/app.html, in dist/runtime/*.gz, so the panel
// does not have to load and parse them on every open. The first time one is needed it is read from the Sidekick server
// over the same MCP channel as every other call (no localhost fetch, so the host CSP and VPN route changes do not
// matter), in chunks so no single tool result gets large.

let fetchChunk = null;

/** app.mjs wires this to the app-only `sidekick_ui_runtime` tool. */
export function setRuntimeFetcher(fn) {
  fetchChunk = fn;
}

const inlineElement = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);

export function hasRuntimePayload(id) {
  return Boolean(inlineElement(id)?.textContent || fetchChunk);
}

function decodeBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function fetchPacked(name, label) {
  const parts = [];
  let offset = 0;
  for (;;) {
    const res = await fetchChunk({ name, offset });
    if (!res || typeof res.data !== 'string' || !Number.isFinite(res.total)) {
      throw new Error(`${label} payload unavailable — restart the "sidekick" MCP server`);
    }
    const bytes = decodeBase64(res.data);
    parts.push(bytes);
    offset += bytes.length;
    if (offset >= res.total) return parts;
    if (!bytes.length) throw new Error(`${label} payload is incomplete`);
  }
}

/**
 * Returns the unpacked text of a payload. `id` is the <script type="text/plain"> element that may carry it inline
 * (test pages), `name` is the file the server holds.
 */
export async function loadRuntimeText(id, name, label) {
  const el = inlineElement(id);
  const inline = el?.textContent?.trim();
  if (!inline && !fetchChunk) throw new Error(`${label} payload missing from bundle`);
  if (typeof DecompressionStream === 'undefined') throw new Error('DecompressionStream unsupported');
  const parts = inline ? [decodeBase64(inline)] : await fetchPacked(name, label);
  if (inline) el.textContent = ''; // release the packed copy
  const stream = new Blob(parts).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}
