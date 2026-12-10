import type { ParamKind, WorkflowParamSpec } from "../shared/types.js";
import { isSeedInput, seedInteger, seedRangeFromInputSpec } from "./seed.js";
import { DYNAMIC_COMBO_V3, dynamicComboChoiceSlots, parameterInputLookup, type resolveWorkflowInputSpec } from "./input-schema.js";

export const WORKFLOW_PARAMETER_PAGE_LIMITS = Object.freeze({
  searchLength: 160,
  limit: 32,
  choiceLimit: 8,
  identifierBytes: 256,
  choiceBytes: 384,
});

export interface WorkflowParameterPageOptions {
  search?: string;
  offset?: number;
  limit?: number;
  kind?: ParamKind;
  exactKeys?: readonly string[];
  includeChoices?: boolean;
  choiceOffset?: number;
  choiceLimit?: number;
}

export const WORKFLOW_EDITOR_LIMITS = Object.freeze({
  rows: 16, choiceLimit: 32, pageValueBytes: 2048, valueBytes: 64 * 1024, exactKeyLimit: 32,
});

export interface WorkflowEditorPageOptions extends WorkflowParameterPageOptions {
  exactKeys?: readonly string[];
  kind?: ParamKind;
}

const identifiers = ["key", "nodeId", "inputName", "nodeType"] as const;
type Identifier = (typeof identifiers)[number];
type ValueType = WorkflowParamSpec["valueType"];

export interface WorkflowParameterPageItem extends Partial<Record<Identifier, string>> {
  valueType: ValueType | "unknown";
  kind: ParamKind | "unknown";
  semanticLabel: string;
  semanticLabelZh: string;
  min?: number;
  max?: number;
  step?: number;
  /** Effective live unsigned 64-bit interval, lossless JSON decimal strings.
   * When unavailable, a saved numeric hint is not evidence of a live range. */
  seedRange?: { source: "live"; min: string; max: string } | { source: "unavailable" };
  loadAreaSlot?: string;
  omittedIdentifiers?: Identifier[];
  /** Source of the input declaration or fallback catalog. */
  choiceSource?: "live" | "saved" | "unavailable";
  /** Count in this input's enum (live, or potentially incomplete saved snapshot). */
  choiceCount?: number;
  /** Present for prompt controls with enum metadata; those strings are not returned. */
  choiceValuesOmitted?: "prompt";
  choicePage?: {
    offset: number;
    limit: number;
    items: string[];
    /** Count of values omitted in this window because copying them would be unsafe or misleading. */
    omittedCount: number;
    nextOffset?: number;
  };
}

export interface WorkflowParameterPage {
  total: number;
  offset: number;
  limit: number;
  nextOffset?: number;
  items: WorkflowParameterPageItem[];
}

const valueTypes = new Set<unknown>(["string", "number", "integer", "boolean"]);
// Never read a workflow-provided label, title, description or scalar value into this projection.
const semanticLabels = {
  positive_prompt: ["Positive prompt", "正向提示词"],
  negative_prompt: ["Negative prompt", "反向提示词"],
  seed: ["Seed", "随机种子"],
  steps: ["Sampling steps", "采样步数"],
  cfg: ["Guidance", "引导系数"],
  sampler: ["Sampler", "采样器"],
  scheduler: ["Scheduler", "调度器"],
  denoise: ["Denoise", "重绘幅度"],
  width: ["Width", "宽度"],
  height: ["Height", "高度"],
  batch_size: ["Latent batch size", "潜空间批量"],
  frames: ["Frame count", "视频帧数"],
  fps: ["Frame rate", "帧率"],
  model: ["Model", "模型"],
  vae: ["VAE", "VAE 模型"],
  lora: ["LoRA", "LoRA 模型"],
  image: ["Image input", "输入图片"],
  video: ["Video input", "输入视频"],
  audio: ["Audio input", "输入音频"],
  number: ["Numeric input", "数值参数"],
  string: ["Text input", "文本参数"],
  boolean: ["Boolean input", "布尔参数"],
  unknown: ["Parameter", "参数"],
} as const satisfies Record<ParamKind | "unknown", readonly [string, string]>;

function pageInteger(value: number | undefined, fallback: number, minimum: number, maximum = Number.MAX_SAFE_INTEGER) {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? Math.max(minimum, Math.min(maximum, value))
    : fallback;
}

function boundedLiteral(value: unknown, bytes: number, allowEmpty = false): value is string {
  // Count the actually escaped UTF-8 representation, not just characters.
  return typeof value === "string" && (allowEmpty || value.length > 0) && value.length <= bytes &&
    !/[\x00-\x1f\x7f\u2028-\u202e\u2066-\u2069]/u.test(value) &&
    Buffer.byteLength(JSON.stringify(value), "utf8") <= bytes;
}

function ownValue(object: unknown, key: string): unknown {
  return object !== null && typeof object === "object" && Object.hasOwn(object, key)
    ? (object as Record<string, unknown>)[key] : undefined;
}

function parameterChoices(param: WorkflowParamSpec, input: ReturnType<typeof resolveWorkflowInputSpec>, catalog?: Record<string, unknown>): {
  source?: WorkflowParameterPageItem["choiceSource"];
  values?: readonly unknown[];
} {
  const { spec, dynamicPath } = input;
  if (spec !== undefined) {
    if (!Array.isArray(spec)) return { source: "live" };
    const [type, metadata] = spec;
    if (Array.isArray(type)) return { source: "live", values: type };
    if (type === DYNAMIC_COMBO_V3) {
      const values = dynamicComboChoiceSlots(spec);
      return values ? { source: "live", values } : { source: "unavailable" };
    }
    const options = type === "COMBO" ? ownValue(metadata, "options") : undefined;
    return Array.isArray(options)
      ? { source: "live", values: options }
      : { source: "live" };
  }
  if (dynamicPath) return { source: "unavailable" };
  return Array.isArray(param?.choices)
    ? { source: "saved", values: param.choices }
    : { source: catalog ? "unavailable" : undefined };
}

/**
 * Stable, content-free index of the supplied editable parameter list.
 * Page and choice cursors are independent. An omitted literal always consumes
 * its existing choice index, and never appears as a clipped, unusable value.
 */
export function workflowParameterPage(
  params: readonly WorkflowParamSpec[],
  options: WorkflowParameterPageOptions = {},
  catalog?: Record<string, unknown>,
  apiPrompt?: Record<string, unknown>,
): WorkflowParameterPage {
  return projectParameterPage(params, options, catalog, apiPrompt, WORKFLOW_PARAMETER_PAGE_LIMITS.limit, (param, row, input) => {
    const enriched: WorkflowParameterPageItem = { ...row };
    if (boundedLiteral(param.loadAreaSlot, WORKFLOW_PARAMETER_PAGE_LIMITS.identifierBytes)) {
      enriched.loadAreaSlot = param.loadAreaSlot;
    }
    const { spec, dynamicPath } = input;
    const metadata: unknown = Array.isArray(spec) ? spec[1] : undefined;
    for (const bound of ["min", "max", "step"] as const) {
      const live = ownValue(metadata, bound);
      const n = live === undefined && !dynamicPath ? param[bound] : live;
      if (typeof n === "number" && Number.isFinite(n) && (!(param.kind === "seed" || Number.isInteger(n)) || Number.isSafeInteger(n))) {
        enriched[bound] = n;
      }
    }
    if (param.kind === "seed" && isSeedInput(param.inputName)) {
      // Keep legacy numeric fields for older callers; newer clients should use
      // this exact effective interval and never use a rounded decimal.
      try {
        const { min, max } = seedRangeFromInputSpec(spec);
        enriched.seedRange = { source: "live", min: min.toString(), max: max.toString() };
      } catch {
        if (catalog) enriched.seedRange = { source: "unavailable" };
      }
    }
    return enriched;
  });
}

function projectParameterPage<T>(
  params: readonly WorkflowParamSpec[],
  options: WorkflowEditorPageOptions,
  catalog: Record<string, unknown> | undefined,
  apiPrompt: Record<string, unknown> | undefined,
  maxRows: number,
  decorate: (param: WorkflowParamSpec, row: WorkflowParameterPageItem, input: ReturnType<typeof resolveWorkflowInputSpec>) => T,
): Omit<WorkflowParameterPage, "items"> & { items: T[] } {
  const { identifierBytes, choiceBytes, searchLength } = WORKFLOW_PARAMETER_PAGE_LIMITS;
  if (options.search !== undefined && (typeof options.search !== "string" || options.search.length > searchLength))
    throw new RangeError("Workflow parameter search is too long.");
  const search = options.search?.trim().toLowerCase();
  const offset = pageInteger(options.offset, 0, 0);
  const limit = pageInteger(options.limit, 16, 1, maxRows);
  const choiceOffset = pageInteger(options.choiceOffset, 0, 0);
  const choiceLimit = pageInteger(options.choiceLimit, 4, 1, WORKFLOW_PARAMETER_PAGE_LIMITS.choiceLimit);
  if (options.exactKeys && options.exactKeys.length > WORKFLOW_EDITOR_LIMITS.exactKeyLimit)
    throw new RangeError("Too many exact workflow parameter keys.");
  const exactKeys = options.exactKeys ? new Set(options.exactKeys) : undefined;
  const items: T[] = [];
  const findInput = parameterInputLookup(params, catalog, apiPrompt);
  let total = 0;

  for (const param of params) {
    if (!param || typeof param !== "object") continue;
    if (exactKeys && !exactKeys.has(param?.key)) continue;
    if (options.kind && options.kind !== param?.kind) continue;
    const kind = typeof param?.kind === "string" && Object.hasOwn(semanticLabels, param.kind) ? param.kind : "unknown";
    const [semanticLabel, semanticLabelZh] = semanticLabels[kind];
    const valueType = valueTypes.has(param?.valueType) ? param.valueType : "unknown";
    if (search && ![kind, valueType, semanticLabel, semanticLabelZh, ...identifiers.map(field => param?.[field])]
      .some(term => typeof term === "string" && term.toLowerCase().includes(search))) continue;
    const index = total++;
    if (index < offset || items.length >= limit) continue;

    const row: WorkflowParameterPageItem = { kind, valueType, semanticLabel, semanticLabelZh };
    for (const field of identifiers) {
      const literal = param?.[field];
      if (boundedLiteral(literal, identifierBytes)) row[field] = literal;
      else (row.omittedIdentifiers ??= []).push(field);
    }
    const input = findInput(param);
    const choices = parameterChoices(param, input, catalog);
    if (choices.source) row.choiceSource = choices.source;
    if (choices.values) {
      row.choiceCount = choices.values.length;
      if (kind === "positive_prompt" || kind === "negative_prompt") {
        if (row.choiceCount) row.choiceValuesOmitted = "prompt";
      } else if (options.includeChoices) {
        const window = choices.values.slice(choiceOffset, choiceOffset + choiceLimit);
        const available = window.filter(value => boundedLiteral(value, choiceBytes, true));
        const end = choiceOffset + window.length;
        row.choicePage = {
          offset: choiceOffset,
          limit: choiceLimit,
          items: available,
          omittedCount: window.length - available.length,
          ...(end < row.choiceCount ? { nextOffset: end } : {}),
        };
      }
    }
    items.push(decorate(param, row, input));
  }

  const end = offset + items.length;
  return { total, offset, limit, ...(end < total ? { nextOffset: end } : {}), items };
}

type EditorScalar = string | number | boolean;
type EditorValueKey = "currentValue" | "defaultValue";
export type WorkflowEditorScalarValues = Partial<Record<EditorValueKey, EditorScalar>> & {
  omittedValues?: EditorValueKey[];
};
export type WorkflowEditorPageItem = Omit<WorkflowParameterPageItem, "choicePage" | "choiceValuesOmitted" | "semanticLabel" | "semanticLabelZh"> &
  WorkflowEditorScalarValues & {
    label: string;
    labelZh: string;
    editable: boolean;
    min?: number;
    max?: number;
    step?: number;
    loadAreaSlot?: string;
  };

function isExactEditorValue(value: unknown, param: WorkflowParamSpec, bytes: number): value is EditorScalar {
  if (param.kind === "seed") return seedInteger(value) !== undefined;
  if (typeof value === "number") return (param.valueType === "number" || param.valueType === "integer") &&
    Number.isFinite(value) && (!(Number.isInteger(value) || param.valueType === "integer") || Number.isSafeInteger(value));
  if (typeof value === "boolean") return param.valueType === "boolean";
  // Multiline prompts are valid in the app editor. Check the escaped JSON bytes
  // without replacing newlines or returning a non-executable clipped value.
  return param.valueType === "string" && typeof value === "string" && value.length <= bytes &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value) && Buffer.byteLength(JSON.stringify(value)) <= bytes;
}

function activeEditorInput(param: WorkflowParamSpec, apiPrompt?: Record<string, unknown>) {
  const node = ownValue(apiPrompt, param.nodeId);
  const inputs = ownValue(node, "inputs");
  const nodeType = ownValue(node, "class_type");
  return apiPrompt
    ? { hasInput: inputs !== null && typeof inputs === "object" && !Array.isArray(inputs) &&
        (Object.hasOwn(inputs, param.inputName) || !!param.loadAreaSlot) &&
        (nodeType === undefined || nodeType === param.nodeType),
      current: ownValue(inputs, param.inputName) }
    : { hasInput: true, current: param.currentValue };
}

function editableEditorInput(param: WorkflowParamSpec, active: ReturnType<typeof activeEditorInput>) {
  return active.hasInput && valueTypes.has(param.valueType) &&
    (active.current === undefined || ["string", "number", "boolean"].includes(typeof active.current)) &&
    ([param.key, param.nodeId, param.inputName] as const).every(id => boundedLiteral(id, WORKFLOW_PARAMETER_PAGE_LIMITS.identifierBytes));
}

function editorValues(param: WorkflowParamSpec, current: unknown, bytes: number): WorkflowEditorScalarValues {
  const values: WorkflowEditorScalarValues = {};
  for (const [key, raw] of [["currentValue", current], ["defaultValue", param.defaultValue]] as const) {
    if (raw === undefined) continue;
    if (isExactEditorValue(raw, param, bytes)) values[key] = raw;
    else (values.omittedValues ??= []).push(key);
  }
  return values;
}

/** App-only values; never use this projection for model-visible parameterView. */
export function workflowEditorParameterPage(
  params: readonly WorkflowParamSpec[], options: WorkflowEditorPageOptions = {},
  catalog?: Record<string, unknown>, apiPrompt?: Record<string, unknown>,
): Omit<WorkflowParameterPage, "items"> & { items: WorkflowEditorPageItem[] } {
  return projectParameterPage(params, { ...options, includeChoices: false }, catalog, apiPrompt, WORKFLOW_EDITOR_LIMITS.rows, (param, row, input) => {
    const { semanticLabel, semanticLabelZh, choicePage: _choices, choiceValuesOmitted: _prompt, ...visible } = row;
    const active = activeEditorInput(param, apiPrompt);
    const editable = editableEditorInput(param, active) && (!input.dynamicPath || input.spec !== undefined);
    const result: WorkflowEditorPageItem = { ...visible, editable, label: semanticLabel, labelZh: semanticLabelZh };
    if (!editable) return result;
    Object.assign(result, editorValues(param, active.current, WORKFLOW_EDITOR_LIMITS.pageValueBytes));
    if (boundedLiteral(param.loadAreaSlot, WORKFLOW_PARAMETER_PAGE_LIMITS.identifierBytes)) result.loadAreaSlot = param.loadAreaSlot;
    const { spec, dynamicPath } = input;
    const metadata: unknown = Array.isArray(spec) ? spec[1] : undefined;
    for (const bound of ["min", "max", "step"] as const) {
      const live = ownValue(metadata, bound);
      const n = live === undefined && !dynamicPath ? param[bound] : live;
      if (typeof n === "number" && Number.isFinite(n) && (!(param.kind === "seed" || Number.isInteger(n)) || Number.isSafeInteger(n)))
        result[bound] = n;
    }
    return result;
  });
}

function findEditorParam(params: readonly WorkflowParamSpec[], key: string) {
  if (!boundedLiteral(key, WORKFLOW_PARAMETER_PAGE_LIMITS.identifierBytes)) return undefined;
  return params.find(param => param?.key === key);
}

/** Exact-key app-only fetch for a value which did not fit in the parameter page. */
export function workflowEditorValue(params: readonly WorkflowParamSpec[], key: string, apiPrompt?: Record<string, unknown>) {
  const param = findEditorParam(params, key);
  if (!param) return undefined;
  const active = activeEditorInput(param, apiPrompt);
  if (!editableEditorInput(param, active)) return undefined;
  return { key, editable: true, ...editorValues(param, active.current, WORKFLOW_EDITOR_LIMITS.valueBytes) };
}

export function workflowEditorChoices(
  params: readonly WorkflowParamSpec[], key: string, options: {offset?: number; limit?: number} = {},
  catalog?: Record<string, unknown>, apiPrompt?: Record<string, unknown>,
) {
  const param = findEditorParam(params, key);
  if (!param || !editableEditorInput(param, activeEditorInput(param, apiPrompt))) return undefined;
  const input = parameterInputLookup(params, catalog, apiPrompt)(param);
  const choices = parameterChoices(param, input, catalog);
  const total = choices.values?.length ?? 0;
  const offset = pageInteger(options.offset, 0, 0);
  const limit = pageInteger(options.limit, 16, 1, WORKFLOW_EDITOR_LIMITS.choiceLimit);
  const source = choices.source ?? "unavailable";
  if (param.kind === "positive_prompt" || param.kind === "negative_prompt")
    return { key, total, offset, limit, items: [], omittedCount: 0, source, ...(total ? { choiceValuesOmitted: "prompt" as const } : {}) };
  const window = choices.values?.slice(offset, offset + limit) ?? [];
  const items = window.filter(value => boundedLiteral(value, WORKFLOW_PARAMETER_PAGE_LIMITS.choiceBytes, true));
  const end = offset + window.length;
  return { key, total, offset, limit, items, omittedCount: window.length - items.length, source, ...(end < total ? { nextOffset: end } : {}) };
}
