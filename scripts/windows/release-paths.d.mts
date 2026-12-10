export function assertReleasePath(name: unknown): asserts name is string;
export function releasePathRegistry(): (name: string, kind?: "file" | "directory") => void;
export function parseReleaseChecksums(text: string): Map<string, string>;
