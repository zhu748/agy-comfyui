import { randomBytes } from "node:crypto";

export const MAX_SEED = (1n << 64n) - 1n;
const extendedJSON = JSON as typeof JSON & {
  parse(text: string, revive: (key: string, value: unknown, context?: { source?: string }) => unknown): unknown;
  rawJSON(text: string): unknown;
};

export function isSeedInput(name: string) {
  return /^(?:seed|noise_seed|random_seed)$/.test(name);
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
  return seed >= (seedInteger(min) ?? 0n) && seed <= (seedInteger(max) ?? MAX_SEED);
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
    const info = catalog?.[node.class_type] as {
      input?: { required?: Record<string, unknown[]>; optional?: Record<string, unknown[]> };
    } | undefined;
    let inputs: Record<string, unknown> | undefined;
    for (const [name, input] of Object.entries(node.inputs)) {
      if (!isSeedInput(name) || Array.isArray(input)) continue;
      const type = (info?.input?.required?.[name] || info?.input?.optional?.[name])?.[0];
      if (type !== "INT" && (type !== undefined || !/^(?:KSampler|RandomNoise|SamplerCustom)/.test(node.class_type))) continue;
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
