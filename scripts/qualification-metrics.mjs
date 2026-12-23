// Snapshot RSS is not a process lifetime high-water mark. Node's maxRSS is
// converted to bytes at collection time; every retained snapshot must carry it.
export function collectorPeakRssBytes(snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length === 0)
    throw Error("Missing collector memory evidence");
  let peak = 0;
  for (const snapshot of snapshots) {
    if (!snapshot || typeof snapshot !== "object")
      throw Error("Invalid collector snapshot evidence");
    for (const key of ["rss", "peakRssBytes"])
      if (!Number.isSafeInteger(snapshot[key]) || snapshot[key] <= 0)
        throw Error(`Invalid collector ${key} evidence`);
    peak = Math.max(peak, snapshot.rss, snapshot.peakRssBytes);
  }
  return peak;
}
