/** Queue/history snapshots and targeted cancel receipts are complete HTTP 200
 * replies. A proxy's deferred/partial response or login page is not evidence. */
export function isCompleteQueueReply(response: Response, allowNoContent = false): boolean {
  const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  return (response.status === 200 || (allowNoContent && response.status === 204)) &&
    !response.headers.has('content-range') && mime !== 'text/html' && mime !== 'application/xhtml+xml';
}

export function isLegacyQueueAck(bytes: Uint8Array): boolean {
  const text = Buffer.from(bytes).toString('utf8').trim();
  // Stock ComfyUI returns an empty body; compatible wrappers may return {}.
  return !text || /^\{\s*\}$/.test(text);
}
