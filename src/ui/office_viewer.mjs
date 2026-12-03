// Opt-in Microsoft Office Online viewer (same embed ILC uses). The local server first makes the file reachable at a
// temporary public URL (Cloudflare tunnel); Microsoft's servers download it from there to render it.

export const MS_VIEWER_BASE = 'https://view.officeapps.live.com/op/embed.aspx?src=';

export function microsoftEmbedUrl(publicUrl) {
  return `${MS_VIEWER_BASE}${encodeURIComponent(publicUrl)}`;
}

/**
 * Asks the local server for a temporary public link (`shareApiUrl`), then shows Microsoft's viewer for it in `host`.
 * Resolves to { url, expiresAt, destroy }.
 */
export async function mountMicrosoftViewer(host, shareApiUrl) {
  const res = await fetch(shareApiUrl);
  let body = null;
  try {
    body = await res.json();
  } catch {
    // non-JSON error body
  }
  if (!res.ok || !body?.url) throw new Error(body?.error || `Could not create a temporary link (HTTP ${res.status})`);
  const iframe = host.ownerDocument.createElement('iframe');
  iframe.className = 'rich-pdf-frame';
  iframe.title = 'Microsoft Office viewer';
  host.textContent = '';
  host.appendChild(iframe);
  iframe.src = microsoftEmbedUrl(body.url);
  return {
    url: body.url,
    expiresAt: body.expiresAt,
    destroy() {
      iframe.src = 'about:blank';
      iframe.remove();
    },
  };
}
