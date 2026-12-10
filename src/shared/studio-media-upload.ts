export const STUDIO_REQUEST_PAYLOAD_BUDGET = 15 * 1024 * 1024; // Leave 1 MiB of the 16 MiB stdio buffer for the envelope.

// Native stdio has a 16 MiB total request buffer. 11 MiB encodes to about
// 14.67 MiB, leaving >1 MiB for the envelope/metadata. The restored coordinator
// already limits decoded media to 8 MiB, independently of stdio.
export function studioMediaUploadLimit(restored: boolean) {
  const maxMiB = restored ? 8 : Math.floor(STUDIO_REQUEST_PAYLOAD_BUDGET * 3 / 4 / (1024 * 1024));
  return { maxMiB, maxBytes: maxMiB * 1024 * 1024 };
}

export function studioMediaUploadIssue(encoded: unknown, maxBytes: number) {
  if (encoded === undefined || encoded === '') return 'empty';
  if (typeof encoded !== 'string') return 'invalid_base64';
  if (encoded.length > Math.ceil(maxBytes / 3) * 4) return 'too_large';
  if (encoded.length % 4 !== 0) return 'invalid_base64';
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  // Neighboring raw lengths can have the same encoded length. Check the
  // padding-adjusted size before allocating a Buffer or forwarding to IPC.
  if (encoded.length / 4 * 3 - padding > maxBytes) return 'too_large';
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return 'invalid_base64';
}
