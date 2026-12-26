const scopeKeys = ["app", "environment", "service", "range", "from", "to"];

// Cross-page links preserve monitoring context, never another page's cursor/tab.
export function queryWith(
  params: URLSearchParams,
  patch: Record<string, string | undefined> = {},
) {
  const next = new URLSearchParams();
  for (const key of scopeKeys) {
    const value = params.get(key);
    if (value) next.set(key, value);
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value) next.set(key, value);
    else next.delete(key);
  }
  return next.toString();
}

/**
 * Where to go after signing in: the page that asked for it, or the Overview.
 * Only a path of this Console counts. A browser reads "//host" and "/\host" as
 * another site, also where they only appear once "." segments are resolved.
 */
export function returnPath(path: unknown, origin = window.location.origin) {
  if (
    typeof path !== "string" ||
    !path.startsWith("/") ||
    !URL.canParse(path, origin)
  )
    return "/overview";
  const url = new URL(path, origin);
  return url.origin === origin && !url.pathname.startsWith("//")
    ? url.pathname + url.search + url.hash
    : "/overview";
}
