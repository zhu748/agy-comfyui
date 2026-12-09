/** Windows treats these basenames as devices even with extensions. */
export function isWindowsDeviceName(name: string): boolean {
  return /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);
}

/** Shared Windows-safe basename contract for an authored legacy workflow reference. */
const referencePattern = /^[A-Za-z0-9_\u3400-\u9fff][A-Za-z0-9_\u3400-\u9fff .-]{0,66}\.(?:md|txt)$/i;
export function validReferenceName(name: string): boolean {
  return referencePattern.test(name) && !isWindowsDeviceName(name);
}
