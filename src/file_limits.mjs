// Size limits for file previews and remote editing, changeable in Settings → Files & Preview.
// Used on both sides: the server (SFTP edit, image preview) and the UI (PDF / DOCX / XLSX viewers).
import { clampToSpec, createLimitsStore } from './limit_spec.mjs';

export const FILE_LIMIT_SPECS = Object.freeze({
  filePdfMaxMb: Object.freeze({ min: 10, max: 500, def: 200 }),
  fileDocxMaxMb: Object.freeze({ min: 10, max: 300, def: 150 }),
  fileXlsxMaxMb: Object.freeze({ min: 5, max: 200, def: 50 }),
  fileSftpEditMb: Object.freeze({ min: 1, max: 50, def: 5 }),
  // Images travel inline (base64) through a 1 MiB result, so the ceiling stays below that.
  fileImagePreviewKb: Object.freeze({ min: 64, max: 768, def: 512 }),
});

const MB = 1024 * 1024;

export function resolveFileLimits(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const S = FILE_LIMIT_SPECS;
  return {
    pdfMaxBytes: clampToSpec(s.filePdfMaxMb, S.filePdfMaxMb) * MB,
    docxMaxBytes: clampToSpec(s.fileDocxMaxMb, S.fileDocxMaxMb) * MB,
    xlsxMaxBytes: clampToSpec(s.fileXlsxMaxMb, S.fileXlsxMaxMb) * MB,
    sftpEditBytes: clampToSpec(s.fileSftpEditMb, S.fileSftpEditMb) * MB,
    imagePreviewBytes: clampToSpec(s.fileImagePreviewKb, S.fileImagePreviewKb) * 1024,
  };
}

/** Live limits: the server and the UI each point this at their own settings; defaults apply until then. */
export const fileLimits = createLimitsStore(resolveFileLimits);

export function formatMb(bytes) {
  return Number((bytes / MB).toFixed(1));
}
