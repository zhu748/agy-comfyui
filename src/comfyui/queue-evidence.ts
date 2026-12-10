function hasCompleteBody(response: Response): boolean {
  const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  return !response.headers.has('content-range') && mime !== 'text/html' && mime !== 'application/xhtml+xml';
}

/** A deferred or partial response cannot confirm queue state or a write. */
export function isCompleteQueueReply(response: Response, allowNoContent = false): boolean {
  return (response.status === 200 || allowNoContent && response.status === 204) && hasCompleteBody(response);
}

export function isCompleteCreationReply(response: Response): boolean {
  return (response.status === 200 || response.status === 201) && hasCompleteBody(response);
}

export interface ComfyPromptResponse {
  prompt_id: string;
  number?: number;
  node_errors?: Record<string, unknown>;
}

export function isPromptAcknowledgment(value: unknown): value is ComfyPromptResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { prompt_id, number, node_errors, error } = value as Record<string, unknown>;
  return typeof prompt_id === 'string' && /^[a-zA-Z0-9._-]{1,160}$/.test(prompt_id) &&
    prompt_id !== '.' && prompt_id !== '..' && (error == null || error === false) &&
    (number === undefined || typeof number === 'number' && Number.isFinite(number)) &&
    (node_errors === undefined || !!node_errors && typeof node_errors === 'object' && !Array.isArray(node_errors));
}

export function isLegacyQueueAck(bytes: Uint8Array): boolean {
  const text = Buffer.from(bytes).toString('utf8').trim();
  // Stock ComfyUI returns an empty body; compatible wrappers may return {}.
  return !text || /^\{\s*\}$/.test(text);
}

export function targetedCancelAck(value: unknown, expectedPromptId: string): boolean | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const reply = value as Record<string, unknown>;
  if (typeof reply.cancelled !== 'boolean' || (reply.error != null && reply.error !== false)) return;
  if (['prompt_id', 'job_id'].some(key => Object.hasOwn(reply, key) && reply[key] !== expectedPromptId)) return;
  return reply.cancelled;
}
