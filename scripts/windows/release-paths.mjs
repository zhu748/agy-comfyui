// Treat release payloads as portable Windows/macOS/Linux trees even when built
// on Linux. Check ancestors as well as leaves: two files with distinct names
// can still alias the same directory after extraction.
const deviceName = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i;

export function assertReleasePath(name) {
  if (typeof name !== "string" || Buffer.byteLength(name) > 2048)
    throw Error("Non-portable release path: invalid name length");
  const parts = name.split("/");
  if (parts.length > 64 || parts.some(part => !part || Buffer.byteLength(part) > 255 || part === "." || part === ".." ||
        /[<>:"\\|?*\u0000-\u001f\u007f]/u.test(part) || /[ .]$/.test(part) ||
        deviceName.test(part.split(".", 1)[0].trimEnd())))
    throw Error("Non-portable release path: " + JSON.stringify(name));
}

export function releasePathRegistry() {
  const seen = new Map();
  return (name, kind = "file") => {
    assertReleasePath(name);
    const parts = name.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const spelling = parts.slice(0, i).join("/");
      const key = spelling.normalize("NFC").toUpperCase();
      const entryKind = i === parts.length ? kind : "directory";
      const prior = seen.get(key);
      if (prior && (prior.spelling !== spelling || prior.kind !== entryKind))
        throw Error("Conflicting release paths: " + JSON.stringify(prior.spelling) + " and " + JSON.stringify(name));
      if (!prior) seen.set(key, { spelling, kind: entryKind });
    }
  };
}
