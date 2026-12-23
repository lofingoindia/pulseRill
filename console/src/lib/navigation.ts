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
