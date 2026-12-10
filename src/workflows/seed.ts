import { randomBytes } from "node:crypto";
import { resolveWorkflowInputSpec } from "./input-schema.js";

export const MAX_SEED = (1n << 64n) - 1n;
const extendedJSON = JSON as typeof JSON & {
  parse(text: string, revive: (key: string, value: unknown, context?: { source?: string }) => unknown): unknown;
  rawJSON(text: string): unknown;
};

export function isSeedInput(name: string) {
  return /(?:^|\.)(?:seed|noise_seed|random_seed)$/.test(name);
}

// Official TextGenerateV2 stores the seed in the active "on" dynamic
// combo branch. This narrow fallback also serves the guarded executor,
// whose persisted job contains a graph but not the complete live catalog.
export function isTextSamplingSeed(nodeType: string, inputName: string, inputs: Record<string, unknown>) {
  return nodeType === "TextGenerateV2" && inputName === "sampling_mode.seed" &&
    Object.hasOwn(inputs, "sampling_mode") && inputs.sampling_mode === "on";
}

export function seedInteger(value: unknown): bigint | undefined {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) return;
    return BigInt(value);
  }
  if (typeof value !== "string" || !/^\d{1,20}$/.test(value)) return;
  const seed = BigInt(value);
  return seed <= MAX_SEED ? seed : undefined;
}

export function seedValue(seed: bigint): number | string {
  return seed <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(seed) : seed.toString();
}

export function validateSeed(value: unknown, min?: unknown, max?: unknown) {
  const seed = seedInteger(value);
  if (seed === undefined) return false;
  try {
    const range = seedRange(min, max);
    return seed >= range.min && seed <= range.max;
  } catch {
    return false;
  }
}

export interface SeedTarget {
  nodeId: string;
  nodeType: string;
  inputName: string;
}

export interface SeedRange {
  min: bigint;
  max: bigint;
}

function schemaSeedBound(value: unknown, isMin: boolean): bigint {
  if (value === undefined) return isMin ? 0n : MAX_SEED;
  if (typeof value === "string" && /^-?\d{1,128}$/.test(value)) return BigInt(value);
  if (typeof value === "number") {
    const bound = isMin ? Math.ceil(value) : Math.floor(value);
    if (Number.isSafeInteger(bound)) return BigInt(bound);
  }
  throw Error("当前设备的 Seed 范围无法精确读取。");
}

function seedRange(minimum: unknown, maximum: unknown): SeedRange {
  const lower = schemaSeedBound(minimum, true);
  const upper = schemaSeedBound(maximum, false);
  const min = lower < 0n ? 0n : lower;
  const max = upper > MAX_SEED ? MAX_SEED : upper;
  if (min > max) throw Error("当前设备的 Seed 范围不包含有效的无符号 64 位整数。");
  return { min, max };
}

/** The same effective interval drives validation, random sampling and the readback. */
export function seedRangeFromInputSpec(spec: unknown): SeedRange {
  if (!Array.isArray(spec) || spec[0] !== "INT") throw Error("当前设备没有将该 Seed 声明为整数输入。");
  if (spec[1] !== undefined && (!spec[1] || typeof spec[1] !== "object" || Array.isArray(spec[1])))
    throw Error("当前设备的 Seed 范围无法精确读取。");
  return seedRange(spec[1]?.min, spec[1]?.max);
}

export function validateSeedForInputSpec(value: unknown, spec: unknown): boolean {
  const seed = seedInteger(value);
  if (seed === undefined) return false;
  try {
    const { min, max } = seedRangeFromInputSpec(spec);
    return seed >= min && seed <= max;
  } catch {
    return false;
  }
}

/** Only the selected device's integer input may determine an automatic seed. */
function liveSeedSpec(catalog: Record<string, unknown>, nodeType: string, inputName: string, inputs: Readonly<Record<string, unknown>>) {
  const def = Object.hasOwn(catalog, nodeType) ? catalog[nodeType] : undefined;
  return resolveWorkflowInputSpec(def, inputName, key => Object.hasOwn(inputs, key) ? inputs[key] : undefined);
}

export function deviceSeedRange(catalog: Record<string, unknown>, nodeType: string, inputName: string, inputs: Readonly<Record<string, unknown>> = {}): SeedRange {
  const { spec } = liveSeedSpec(catalog, nodeType, inputName, inputs);
  return seedRangeFromInputSpec(spec);
}

export function randomSeedInRange({ min, max }: SeedRange): number | string {
  return seedValue(distinctSeeds(min, max, 1)[0]);
}

/** Keep unsafe JSON numeric seed bounds exact without changing the metadata
 * types of unrelated widgets. ComfyUI commonly declares 2^64−1 as its max. */
export function parseObjectInfoJson(text: string): unknown {
  if (!/"(?:min|max)"\s*:\s*-?\d{16}/u.test(text)) return JSON.parse(text);
  const exactBounds = new WeakMap<object, Record<string, string>>();
  return extendedJSON.parse(text, function (this: object, key: string, value: unknown, context?: { source?: string }) {
    if ((key === "min" || key === "max") && typeof value === "number" && !Number.isSafeInteger(value) &&
        context?.source && /^-?\d{1,128}$/.test(context.source)) {
      const found = exactBounds.get(this) ?? {};
      found[key] = context.source;
      exactBounds.set(this, found);
    } else if (isSeedInput(key) && Array.isArray(value) && value[0] === "INT" &&
        value[1] && typeof value[1] === "object") {
      const exact = exactBounds.get(value[1]);
      if (exact) Object.assign(value[1], exact);
    }
    return value;
  });
}

export function parseWorkflowJson(text: string): Record<string, any> {
  const value = extendedJSON.parse(text.replace(/^\uFEFF/, ""), function (
    this: unknown, key: string, value: unknown, context?: { source?: string },
  ) {
    if ((isSeedInput(key) || Array.isArray(this)) && typeof value === "number" &&
        !Number.isSafeInteger(value) && seedInteger(context?.source) !== undefined) {
      return context!.source;
    }
    return value;
  });
  return value as Record<string, any>;
}

export function wirePromptSeeds(
  graph: Record<string, unknown>,
  catalog?: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(graph).map(([id, value]) => {
    const node = value as { class_type?: string; inputs?: Record<string, unknown> };
    if (!node?.inputs || !node.class_type) return [id, value];
    let inputs: Record<string, unknown> | undefined;
    for (const [name, input] of Object.entries(node.inputs)) {
      if (!isSeedInput(name) || Array.isArray(input)) continue;
      const live = catalog && liveSeedSpec(catalog, node.class_type, name, node.inputs);
      const type = Array.isArray(live?.spec) ? live.spec[0] : undefined;
      if (type !== "INT" && !(type === undefined && (
        (!name.includes(".") && /^(?:KSampler|RandomNoise|SamplerCustom)/.test(node.class_type)) ||
        (!catalog && isTextSamplingSeed(node.class_type, name, node.inputs))
      ))) continue;
      const seed = seedInteger(input);
      if (seed === undefined) throw Error(`Seed ${id}.${name} 须是精确的 64 位无符号整数。`);
      if (typeof input === "string") {
        inputs ??= { ...node.inputs };
        inputs[name] = seed <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(seed) : extendedJSON.rawJSON(seed.toString());
      }
    }
    return [id, inputs ? { ...node, inputs } : value];
  }));
}

export function distinctSeeds(min: bigint, max: bigint, count: number) {
  const span = max - min + 1n;
  if (span < BigInt(count)) throw Error("节点的 Seed 范围不足以生成互异的随机值。");
  const word = 1n << 64n;
  const cap = word - word % span;
  const seen = new Set<bigint>();
  while (seen.size < count) {
    const value = randomBytes(8).readBigUInt64BE();
    if (value < cap) seen.add(min + value % span);
  }
  return [...seen];
}

/** Find one distinct seed for every executable row even when dynamic input
 * branches declare different ranges. Narrow ranges keep every candidate.
 * A wider range needs only N candidates, because there are N rows in total. */
export function distinctSeedsByRow(ranges: readonly SeedRange[]): bigint[] {
  const count = ranges.length;
  if (!count) return [];
  const first = ranges[0];
  if (ranges.every(range => range.min === first.min && range.max === first.max))
    return distinctSeeds(first.min, first.max, count);
  const candidates = ranges.map(({ min, max }) => {
    const span = max - min + 1n;
    return distinctSeeds(min, max, span < BigInt(count) ? Number(span) : count);
  });
  const owners = new Map<bigint, number>();
  const assigned: bigint[] = [];
  const assign = (index: number, seen: Set<bigint>): boolean => {
    for (const seed of candidates[index]) {
      if (seen.has(seed)) continue;
      seen.add(seed);
      const owner = owners.get(seed);
      if (owner !== undefined && !assign(owner, seen)) continue;
      owners.set(seed, index);
      assigned[index] = seed;
      return true;
    }
    return false;
  };
  for (let index = 0; index < count; index++) {
    if (!assign(index, new Set())) throw Error("批次各项的 Seed 范围无法分配互异的值。");
  }
  return assigned;
}

export function incrementingSeedsByRow(ranges: readonly SeedRange[], start?: bigint): bigint[] {
  if (!ranges.length) return [];
  // For each row i, min <= start + i <= max. Intersect the allowed
  // starts before sampling so a random start cannot overflow a later row.
  let min = ranges[0].min, max = ranges[0].max;
  for (const [index, range] of ranges.entries()) {
    const lower = range.min - BigInt(index), upper = range.max - BigInt(index);
    if (lower > min) min = lower;
    if (upper < max) max = upper;
  }
  if (min > max || start !== undefined && (start < min || start > max))
    throw Error("批次递增与一个或多个条目的 Seed 范围不符。");
  const initial = start ?? distinctSeeds(min, max, 1)[0];
  return ranges.map((_, index) => initial + BigInt(index));
}
