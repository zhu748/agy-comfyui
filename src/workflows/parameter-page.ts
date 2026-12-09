import type { ParamKind, WorkflowParamSpec } from "../shared/types.js";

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
  includeChoices?: boolean;
  choiceOffset?: number;
  choiceLimit?: number;
}

const identifiers = ["key", "nodeId", "inputName", "nodeType"] as const;
type Identifier = (typeof identifiers)[number];
type ValueType = WorkflowParamSpec["valueType"];

export interface WorkflowParameterPageItem extends Partial<Record<Identifier, string>> {
  valueType: ValueType | "unknown";
  kind: ParamKind | "unknown";
  semanticLabel: string;
  semanticLabelZh: string;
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

function parameterChoices(param: WorkflowParamSpec | undefined, catalog?: Record<string, unknown>): {
  source?: WorkflowParameterPageItem["choiceSource"];
  values?: readonly unknown[];
  dynamicKeys?: boolean;
} {
  if (catalog && typeof param?.nodeType === "string" && typeof param.inputName === "string") {
    const input = ownValue(ownValue(catalog, param.nodeType), "input");
    for (const section of ["required", "optional"]) {
      const fields = ownValue(input, section);
      if (fields === null || typeof fields !== "object" || !Object.hasOwn(fields, param.inputName)) continue;
      const spec = ownValue(fields, param.inputName);
      if (!Array.isArray(spec)) return { source: "live" };
      const [type, metadata] = spec;
      if (Array.isArray(type)) return { source: "live", values: type };
      const options = type === "COMBO" || type === "COMFY_DYNAMICCOMBO_V3" ? ownValue(metadata, "options") : undefined;
      return Array.isArray(options)
        ? { source: "live", values: options, dynamicKeys: type === "COMFY_DYNAMICCOMBO_V3" }
        : { source: "live" };
    }
  }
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
): WorkflowParameterPage {
  const { identifierBytes, choiceBytes, searchLength } = WORKFLOW_PARAMETER_PAGE_LIMITS;
  if (options.search !== undefined && (typeof options.search !== "string" || options.search.length > searchLength))
    throw new RangeError("Workflow parameter search is too long.");
  const search = options.search?.trim().toLowerCase();
  const offset = pageInteger(options.offset, 0, 0);
  const limit = pageInteger(options.limit, 16, 1, WORKFLOW_PARAMETER_PAGE_LIMITS.limit);
  const choiceOffset = pageInteger(options.choiceOffset, 0, 0);
  const choiceLimit = pageInteger(options.choiceLimit, 4, 1, WORKFLOW_PARAMETER_PAGE_LIMITS.choiceLimit);
  const items: WorkflowParameterPageItem[] = [];
  let total = 0;

  for (const param of params) {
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
    const choices = parameterChoices(param, catalog);
    if (choices.source) row.choiceSource = choices.source;
    if (choices.values) {
      row.choiceCount = choices.values.length;
      if (kind === "positive_prompt" || kind === "negative_prompt") {
        if (row.choiceCount) row.choiceValuesOmitted = "prompt";
      } else if (options.includeChoices) {
        const window = choices.values.slice(choiceOffset, choiceOffset + choiceLimit);
        const literals = choices.dynamicKeys ? window.map(option => ownValue(option, "key")) : window;
        const available = literals.filter(value => boundedLiteral(value, choiceBytes, true));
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
    items.push(row);
  }

  const end = offset + items.length;
  return { total, offset, limit, ...(end < total ? { nextOffset: end } : {}), items };
}
