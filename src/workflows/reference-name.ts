/** Shared Windows-safe basename contract for an authored legacy workflow reference. */
const referencePattern = /^[A-Za-z0-9_\u3400-\u9fff][A-Za-z0-9_\u3400-\u9fff .-]{0,66}\.(?:md|txt)$/i;
export function validReferenceName(n: string) { return referencePattern.test(n) && !/[ .]$/.test(n) && !/^\s|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(n); }
