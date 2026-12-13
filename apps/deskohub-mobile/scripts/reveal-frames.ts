/** Read Android gfxinfo framestats from stdin. Never persist raw device logs.
 * The native frame ring is bounded, so report its sample size separately
 * from the whole-run counters. Ignore startup/flagged and incomplete frames. */
export function revealFrameReport(dump: string) {
  const draw: number[] = [];
  const total: number[] = [];
  let columns: string[] = [];
  for (const line of dump.split(/\r?\n/)) {
    if (line.startsWith("Flags,")) {
      columns = line.split(",");
      continue;
    }
    if (!line.startsWith("0,")) continue;
    const row = line.split(",");
    const timestamp = (key: string) => Number(row[columns.indexOf(key)]);
    const vsync = timestamp("IntendedVsync");
    const start = timestamp("DrawStart");
    const queued = timestamp("SyncQueued");
    const end = timestamp("FrameCompleted");
    if (
      !(
        vsync > 0 &&
        vsync <= start &&
        start <= queued &&
        queued <= end &&
        Number.isSafeInteger(end)
      )
    )
      continue;
    draw.push((queued - start) / 1e6);
    total.push((end - vsync) / 1e6);
  }
  if (!total.length)
    throw new Error(
      "No complete frames. Run the reveal benchmark and capture gfxinfo with framestats."
    );
  const times = (samples: number[]) => {
    samples.sort((a, b) => a - b);
    const percentile = (fraction: number) =>
      Number(samples[Math.ceil(fraction * samples.length) - 1]!.toFixed(2));
    return { p50: percentile(0.5), p95: percentile(0.95) };
  };
  return {
    rendered:
      Number(/^Total frames rendered: (\d+)/m.exec(dump)?.[1]) || undefined,
    janky: /^Janky frames: (.+)$/m.exec(dump)?.[1],
    sampledFrames: total.length,
    uiDrawMs: times(draw),
    vsyncToCompletionMs: times(total),
  };
}

if (import.meta.main) {
  process.stdout.write(
    `${JSON.stringify(revealFrameReport(await Bun.stdin.text()), null, 2)}\n`
  );
}
