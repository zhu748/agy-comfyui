// Only the explicit terminal signals are shared. Native and scoped engines
// have different legacy rules for output-only history and ownership.
type Row = Record<string, unknown>;
const record = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
export function terminalEvidence(status: unknown, promptId: string) {
  const s = record(status) ? status : {};
  const messages: unknown[] = Array.isArray(s.messages) ? s.messages : [];
  let interrupted = false, successEvent = false, error: Row | undefined;
  for (const item of messages) {
    if (!Array.isArray(item) ||
        !['execution_interrupted', 'execution_error', 'execution_success'].includes(item[0])) continue;
    const data = record(item[1]) ? item[1] : {};
    if (Object.hasOwn(data, 'prompt_id') && data.prompt_id !== promptId) return;
    if (item[0] === 'execution_interrupted') interrupted = true;
    else if (item[0] === 'execution_error') error ??= data;
    else successEvent = true;
  }
  const success = s.completed === true || s.status_str === 'success' || successEvent;
  const failed = s.status_str === 'error' || !!error;
  // Official ComfyUI uses status_str:error for interruptions. Two different
  // terminal events, or an explicit success opposed by completed:false, are
  // not a reliable outcome; callers must not adopt files or text from it.
  if (success && (s.completed === false || interrupted || failed) || interrupted && error) return;
  const outcome = interrupted ? 'canceled' : failed ? 'failed' : success ? 'completed' : undefined;
  return {outcome, error} as const;
}
