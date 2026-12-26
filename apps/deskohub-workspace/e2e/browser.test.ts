import { describe, expect, test } from "bun:test";
import { sliceNetworkLogSince } from "./browser";

describe("sliceNetworkLogSince", () => {
  test("returns only lines added since the cursor while no entries were evicted", () => {
    const window = {
      entries: ["line-0", "line-1", "line-2", "line-3"],
      total: 4,
    };

    expect(sliceNetworkLogSince(window, 4)).toEqual({
      log: "",
      nextCursor: 4,
    });
    expect(sliceNetworkLogSince(window, 2)).toEqual({
      log: "line-2\nline-3",
      nextCursor: 4,
    });
    expect(sliceNetworkLogSince(window, 0)).toEqual({
      log: "line-0\nline-1\nline-2\nline-3",
      nextCursor: 4,
    });
  });

  test("excludes earlier evicted entries without losing entries added after the cursor", () => {
    // 500 retained entries represent stream indices 230..729; cursor was at 280.
    const entries = Array.from({ length: 500 }, (_, i) => `entry-${230 + i}`);
    const result = sliceNetworkLogSince({ entries, total: 730 }, 280);

    const lines = result.log.split("\n");
    expect(result.nextCursor).toBe(730);
    expect(lines).toHaveLength(450);
    expect(lines[0]).toBe("entry-280");
    expect(lines.at(-1)).toBe("entry-729");
  });

  test("returns the full retained tail when more than the buffer cap arrived since the cursor", () => {
    const entries = Array.from({ length: 500 }, (_, i) => `entry-${400 + i}`);
    const result = sliceNetworkLogSince({ entries, total: 900 }, 280);

    const lines = result.log.split("\n");
    expect(result.nextCursor).toBe(900);
    expect(lines).toHaveLength(500);
    expect(lines[0]).toBe("entry-400");
    expect(lines.at(-1)).toBe("entry-899");
  });

  test("stays monotonic after clearing retained requests", () => {
    // Cleared at total=300, then two new lines arrived.
    expect(
      sliceNetworkLogSince(
        { entries: ["after-clear-1", "after-clear-2"], total: 302 },
        280
      )
    ).toEqual({
      log: "after-clear-1\nafter-clear-2",
      nextCursor: 302,
    });
    expect(
      sliceNetworkLogSince(
        { entries: ["after-clear-1", "after-clear-2"], total: 302 },
        302
      )
    ).toEqual({
      log: "",
      nextCursor: 302,
    });
  });
});
