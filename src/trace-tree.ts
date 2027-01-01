// Walk down from retained ancestors. Cycles and their descendants are
// unreachable. A missing parent still leaves a visible, partial subtree.
export function visibleSpans(page: {s:string; p:string}[], maxTraceDepth:number) {
  const ids = new Set(page.map(row => row.s));
  const children = new Map<string, string[]>();
  let level: string[] = [];
  for (const row of page) {
    if (!ids.has(row.p)) level.push(row.s);
    else {
      let group = children.get(row.p);
      if (!group) children.set(row.p, (group = []));
      group.push(row.s);
    }
  }
  const visible = new Set<string>();
  for (let depth = 0; depth < maxTraceDepth && level.length; depth++) {
    const next: string[] = [];
    for (const span of level) {
      visible.add(span);
      next.push(...(children.get(span) ?? []));
    }
    level = next;
  }
  return visible;
}
