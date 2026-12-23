import { describe, expect, test } from "bun:test";
import type { ReactElement } from "react";
import { TestWindowDimensions } from "../testing/window-dimensions";
import { elementTree } from "./testing/element-tree";
import { useFontScale, useViewport } from "./viewport";

const at = (fontScale: number) => (node: ReactElement) => (
  <TestWindowDimensions
    value={{ width: 360, height: 780, scale: 3, fontScale }}
  >
    {node}
  </TestWindowDimensions>
);

/** What a hook returns at a text size the device reports. */
const read = (hook: () => number, fontScale: number) => {
  let value: number | undefined;
  elementTree(
    () => {
      value = hook();
      return null;
    },
    {},
    at(fontScale)
  );
  return value;
};

describe("useFontScale", () => {
  test.each([
    [1.29999995, 1.3],
    [1.149999976, 1.15],
    [1.7999999523, 1.8],
    [1, 1],
    [2, 2],
  ])("reads Android's 32-bit %f as %f", (reported, chosen) => {
    expect(read(useFontScale, reported)).toBe(chosen);
    expect(read(() => useViewport().fontScale, reported)).toBe(chosen);
  });

  test("keeps neighbouring sizes apart", () => {
    expect(read(useFontScale, 1.29)).toBeLessThan(1.3);
  });
});
