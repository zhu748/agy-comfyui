// Projection of ComfyUI /object_info/<class>. No cached or workflow-supplied
// schema, arbitrary property traversal, graph mutation, or prompt submission.
import { createHmac } from 'node:crypto';
import { DYNAMIC_COMBO_V3 as dynamic, dynamicComboChoiceSlots, dynamicComboOptions, selectedDynamicComboInputs } from '../workflows/input-schema.js';

type Dict = Record<string, unknown>;
const dict = (v: unknown): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v);
const own = (v: unknown, k: string) => dict(v) && Object.hasOwn(v, k) ? v[k] : undefined;
function options(spec: unknown): readonly unknown[] | undefined {
  if (!Array.isArray(spec)) return;
  if (Array.isArray(spec[0])) return spec[0];
  const list = own(spec[1], 'options');
  if ((spec[0] === 'COMBO' || spec[0] === dynamic) && Array.isArray(list)) return list;
}
const specIn = (inputs: unknown, key: string) =>
  own(own(inputs, 'required'), key) ?? own(own(inputs, 'optional'), key);

export type ChoicePage = {path: string[]; offset?: number; limit?: number; search?: string; expectedRevision?: string};
type ChoiceScope = { key: Buffer; endpoint: string; epoch: number; nodeType: string };

export function nodeChoicePage(def: unknown, query: ChoicePage, scope?: ChoiceScope) {
  const {path, offset = 0, limit = 32} = query;
  const stale=()=>({code:'NODE_CHOICES_CHANGED',
    error:'This choice list, exact path, search, or device changed. Drop the previous page and read again from offset 0.'});
  if (!path.length || path.length % 2 === 0 || path.length > 17)
    return {code: 'INVALID_CHOICE_PATH', error: 'Use alternating input and branch keys, ending at an input.'};
  let spec = specIn(own(def, 'input'), path[0]);
  for (let i = 1; i < path.length; i += 2) {
    if (!Array.isArray(spec) || spec[0] !== dynamic)
      return query.expectedRevision ? stale() : {code: 'CHOICE_PATH_NOT_FOUND', error: 'The parent is not a dynamic combo on this device.'};
    const key = path[i];
    let branch: unknown;
    for (const b of dynamicComboOptions(spec) ?? []) {
      if (own(b, 'key') !== key) continue;
      if (branch !== undefined) return query.expectedRevision ? stale() : {code: 'AMBIGUOUS_CHOICE_PATH', error: 'Duplicate dynamic branch key.'};
      branch = b;
    }
    spec = specIn(selectedDynamicComboInputs(spec,key), path[i + 1]);
  }
  const isDynamic = Array.isArray(spec) && spec[0] === dynamic;
  const all = isDynamic ? dynamicComboChoiceSlots(spec) : options(spec);
  if (!all) return query.expectedRevision ? stale() : {code: 'CHOICE_LIST_UNAVAILABLE', error: 'No usable declared choice list at that exact path on this device.'};
  const search = query.search?.toLowerCase();
  // Hash only the projected stream for this exact query. Unrelated branch
  // declarations are not evidence, while a change outside the current page
  // can change what a continuation would return. Delimit each JSON literal.
  const fingerprint = scope && createHmac('sha256', scope.key).update(JSON.stringify([
    'node-choice-page/v1',scope.endpoint,scope.epoch,scope.nodeType,path,search??'',isDynamic,all.length,
  ]));
  const items: (string | number | boolean)[] = [];
  let matched = 0, omittedCount = 0, nextOffset = offset, bytes=0, pageEnded=false;
  for (const v of all) {
    const value = v;
    const literal = typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
    if (search && (!literal || !String(value).toLowerCase().includes(search))) continue;
    if (fingerprint) fingerprint.update('\n').update(literal ? JSON.stringify(value) : 'null');
    const at = matched++;
    if (at < offset || at - offset >= limit || pageEnded) continue;
    if (!literal || typeof value === 'string' &&
      (Buffer.byteLength(value) > 1024 || isDynamic && (!value.length || value.length>256))) {
      omittedCount++;nextOffset=at+1;continue;
    }
    const cost=Buffer.byteLength(JSON.stringify(value),'utf8')+12;
    if(bytes+cost>52*1024){pageEnded=true;continue;}
    bytes+=cost;items.push(value);nextOffset=at+1;
  }
  const revision = fingerprint?.digest('hex');
  if (query.expectedRevision && query.expectedRevision !== revision) return stale();
  return {choicePage: {path, kind: isDynamic ? 'dynamic_keys' : 'enum', total: all.length, matched,
    offset, limit, items, omittedCount, ...(revision ? {revision} : {}),
    ...(nextOffset < matched ? {nextOffset} : {})}};
}

/** Only visit retained dynamic branches; never deep-clone discarded enumerations. */
export function projectNodeSchema(def: unknown, cap: number) {
  let fieldsLeft = 1024, choicesLeft = 2048;
  const top: Record<string, number> = Object.create(null);
  const nested: {path: string[]; total: number}[] = [];
  function inputs(input: unknown, prefix: string[]): unknown {
    if (!dict(input)) return input;
    const out = {...input};
    for (const section of ['required','optional']) {
      const group = input[section];
      if (!dict(group)) continue;
      const projected: Dict = Object.create(null);
      for (const [name, spec] of Object.entries(group)) {
        if (--fieldsLeft < 0) throw Error('FIELD_BUDGET');
        const path = [...prefix, name];
        const values = options(spec);
        if (!Array.isArray(spec) || !values) { projected[name] = spec; continue; }
        const take = Math.min(cap, choicesLeft, values.length);
        choicesLeft -= take;
        if (take < values.length) {
          if (prefix.length) nested.push({path, total:values.length});
          else top[name] = values.length;
        }
        const kept = values.slice(0, take);
        if (spec[0] === dynamic) {
          for (let i = 0; i < kept.length; i++) {
            const b = kept[i];
            if (dict(b) && Object.hasOwn(b,'inputs')) {
              if (prefix.length >= 16 || typeof b.key !== 'string') throw Error('BRANCH_BUDGET');
              kept[i] = {...b, inputs:inputs(b.inputs, [...path,b.key])};
            }
          }
        }
        projected[name] = Array.isArray(spec[0]) ? [kept, ...spec.slice(1)]
          : [spec[0], {...spec[1], options:kept}, ...spec.slice(2)];
      }
      out[section] = projected;
    }
    return out;
  }
  try {
    const schema = dict(def) && Object.hasOwn(def, 'input') ? {...def, input: inputs(def.input, [])} : def;
    const metadata = {...(Object.keys(top).length ? {choicesTruncated:top} : {}),
      ...(nested.length ? {nestedChoicesTruncated:nested} : {})};
    // Unrecognized extension metadata is preserved for ordinary nodes, but
    // shouldn't let a single exact query consume the entire model context.
    if (Buffer.byteLength(JSON.stringify({schema, ...metadata}, null, 2)) <= 128 * 1024)
      return {schema, metadata};
  } catch (err) {
    if (!(err instanceof RangeError) && !(err instanceof Error && ['FIELD_BUDGET','BRANCH_BUDGET'].includes(err.message))) throw err;
  }
  return {code:'NODE_SCHEMA_TOO_LARGE', error:'Node schema exceeds the readback budget. Use a smaller maxChoices or an exact choicePage path.'};
}
