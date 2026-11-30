interface TimedRow {
  key: string;
  time: number | null;
}

export function orderActivity<T extends TimedRow>(finalized: readonly T[], local: readonly T[]): T[] {
  const waiting = [...local]
    .sort((a, b) => (b.time ?? -Infinity) - (a.time ?? -Infinity) || a.key.localeCompare(b.key))
    .values();
  const rows: T[] = [];
  let next = waiting.next();
  let time = Infinity;
  for (const row of finalized) {
    time = Math.min(time, row.time ?? Infinity);
    while (!next.done && (next.value.time ?? -Infinity) > time) {
      rows.push(next.value);
      next = waiting.next();
    }
    rows.push(row);
  }
  if (!next.done) rows.push(next.value, ...waiting);
  return rows;
}
