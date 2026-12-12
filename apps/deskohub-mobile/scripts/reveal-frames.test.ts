import { expect, test } from "bun:test";
import { revealFrameReport } from "./reveal-frames";

test("reports the Android frame ring separately from the whole run", () => {
  expect(
    revealFrameReport(`Total frames rendered: 250
Janky frames: 25 (10.00%)
Flags,IntendedVsync,DrawStart,SyncQueued,FrameCompleted,
0,1000000,2000000,3000000,11000000,
1,1000000,2000000,3000000,90000000,
0,1000000,2000000,3000000,9223372036854775807,
Flags,DrawStart,IntendedVsync,SyncQueued,FrameCompleted,
0,2000000,1000000,6000000,21000000,
0,2000000,1000000,4000000,16000000,`)
  ).toEqual({
    rendered: 250,
    janky: "25 (10.00%)",
    sampledFrames: 3,
    uiDrawMs: { p50: 2, p95: 4 },
    vsyncToCompletionMs: { p50: 15, p95: 20 },
  });
});
test("missing timing columns cannot give a false pass", () => {
  expect(() => revealFrameReport("Flags,Vsync,\n0,100,")).toThrow(
    "No complete frames"
  );
});
