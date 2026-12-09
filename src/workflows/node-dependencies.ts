/**
 * A Manager map can identify a possible source for a node class; it cannot say
 * whether that pack is installed, healthy, compatible, trusted, or permitted.
 * The optional caller-provisioned map is data only. Nothing here reads a file,
 * makes a request, interprets Manager patterns, or resolves a repository.
 */
export const NODE_DEPENDENCY_LIMITS = Object.freeze({
  reportedClasses: 32, candidatesPerClass: 4, mappingPacks: 25_000, mappingClassEntries: 300_000, classesPerPack: 4096,
});

export type NodeDependencyCandidate =
  | { kind: "registry_id"; id: string }
  | { kind: "repository_hint"; owner: string; name: string };

export interface NodeDependencyCandidates {
  source: "operator_local_manager_map" | "unavailable";
  classCount: number;
  rows: { classType: string; candidates: NodeDependencyCandidate[]; candidatesTruncated?: true; coreListed?: true; classListed?: true }[];
  classListTruncated?: true;
  mappingScanLimited?: true;
  mappingPartial?: true;
}

const safeClass = (x: unknown): x is string =>
  typeof x === "string" && x.length <= 160 && /^[\p{L}\p{N}_][\p{L}\p{N}_ .:()+-]*$/u.test(x);
const safeMap = (x: unknown): x is Record<string, unknown> => {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false;
  const proto = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
};

function classifyPack(key: string): NodeDependencyCandidate | "core" | undefined {
  // A unified Manager map may use a Registry ID. Raw maps often use HTTPS
  // GitHub repository locations. Return only exact authority/name characters
  // from a bare repository URL: no arbitrary host, path, credentials or query.
  if (/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(key) && !["constructor", "prototype"].includes(key.toLowerCase()))
    return key.toLowerCase() === "comfyui" ? "core" : { kind: "registry_id", id: key };
  const match = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]{1,100})\/?$/i.exec(key);
  if (!match) return undefined;
  const [, owner, nameRaw] = match;
  const name = nameRaw.replace(/\.git$/i, "");
  if (!name || name === "." || name === "..") return undefined;
  if (/^(comfyanonymous|comfy-org)$/i.test(owner) && /^comfyui$/i.test(name)) return "core";
  return { kind: "repository_hint", owner, name };
}

function candidateKey(candidate: NodeDependencyCandidate) {
  return candidate.kind === "registry_id" ? "id:" + candidate.id.toLowerCase()
    : "repo:" + candidate.owner.toLowerCase() + "/" + candidate.name.toLowerCase();
}

/** Exact matches only, in first-observed workflow and local map order. */
export function projectNodeDependencyCandidates(
  missingClassTypes: readonly string[],
  mapping: unknown,
): NodeDependencyCandidates {
  const limits = NODE_DEPENDENCY_LIMITS;
  const distinct = new Set(missingClassTypes);
  const visible: string[] = [];
  for (const item of distinct) {
    if (visible.length >= limits.reportedClasses) break;
    if (safeClass(item)) visible.push(item);
  }
  const indexed = new Map(visible.map(classType => [
    classType,
    { classType, candidates: [] as NodeDependencyCandidate[], seen: new Set<string>(), candidatesTruncated: false, coreListed: false, classListed: false },
  ]));
  const available = safeMap(mapping);
  let malformed = false;
  let mappingScanLimited = false;
  let mappingPartial = false;
  if (available && visible.length) {
    let packs = 0, classEntries = 0, hasMappingTuple = false;
    packsLoop: for (const key in mapping) {
      if (!Object.hasOwn(mapping, key)) continue;
      if (++packs > limits.mappingPacks) {
        mappingScanLimited = true;
        break;
      }
      const raw = Object.getOwnPropertyDescriptor(mapping, key)?.value;
      const names: unknown = Array.isArray(raw) ? raw[0] : undefined;
      if (!Array.isArray(names)) {
        mappingPartial = true;
        continue;
      }
      hasMappingTuple = true;
      const candidate = classifyPack(key);
      const identity = candidate && candidate !== "core" ? candidateKey(candidate) : undefined;
      if (names.length > limits.classesPerPack) mappingScanLimited = true;
      for (let i = 0; i < Math.min(names.length, limits.classesPerPack); i++) {
        if (++classEntries > limits.mappingClassEntries) {
          mappingScanLimited = true;
          break packsLoop;
        }
        const type: unknown = names[i];
        if (typeof type !== "string") {
          mappingPartial = true;
          continue;
        }
        const target = indexed.get(type);
        if (!target) continue;
        target.classListed = true;
        if (!candidate) continue;
        if (candidate === "core") {
          target.coreListed = true;
          continue;
        }
        if (!identity || target.seen.has(identity)) continue;
        if (target.candidates.length >= limits.candidatesPerClass) {
          target.candidatesTruncated = true;
          continue;
        }
        target.seen.add(identity);
        target.candidates.push(candidate);
      }
    }
    malformed = packs > 0 && !hasMappingTuple && !mappingScanLimited;
  }
  return {
    source: available && !malformed ? "operator_local_manager_map" : "unavailable",
    classCount: distinct.size,
    rows: [...indexed.values()].map(({ classType, candidates, candidatesTruncated, coreListed, classListed }) => ({
      classType, candidates, ...(candidatesTruncated ? { candidatesTruncated: true as const } : {}),
      ...(coreListed ? { coreListed: true as const } : {}),
      ...(classListed ? { classListed: true as const } : {}),
    })),
    ...(visible.length < distinct.size ? { classListTruncated: true } : {}),
    ...(mappingScanLimited ? { mappingScanLimited: true } : {}),
    ...(mappingPartial && !malformed ? { mappingPartial: true } : {}),
  };
}
