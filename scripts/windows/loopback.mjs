// Diagnostics must target a specific local ComfyUI origin or its /api mount.
// Deliberately avoid general URL/path acceptance and do not alter the selected mount.
export function loopbackEndpoint(raw) {
  const invalid = "需要本机回环 HTTP 地址，可带 /api；不接受远程地址、凭据、其他路径或查询。";
  if (typeof raw !== "string" || raw.trim() !== raw ||
      !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?(?:\/api)?\/?$/i.test(raw))
    throw Error(invalid);
  const url = new URL(raw);
  if (url.port === "0" || !["/", "/api", "/api/"].includes(url.pathname)) throw Error(invalid);
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.href.replace(/\/$/, "");
}
