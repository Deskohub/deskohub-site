import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { useLayoutEffect } from "react";
import { clientRoot } from "../testing/client-root";
import { ScreenShown, useScreenShown } from "./screen-shown";

const { render } = clientRoot();

/** What each commit saw, in order. */
const seen: boolean[] = [];
function Watcher() {
  const shown = useScreenShown();
  useLayoutEffect(() => {
    seen.push(shown);
  }, [shown]);
  return null;
}

describe("useScreenShown", () => {
  test("follows the drawn screens, and holds while one replaces another", async () => {
    await render(<Watcher />);
    await render([<ScreenShown key="a" />, <Watcher key="w" />]);
    expect(seen.at(-1)).toBe(true);
    seen.length = 0;
    await render([<ScreenShown key="b" />, <Watcher key="w" />]);
    expect(seen).toEqual([]);
    await render([<Watcher key="w" />]);
    expect(seen).toEqual([false]);
  });
});

const sourceDir = join(import.meta.dir, "..");

/** Views that draw a scroll view without being a screen's frame. */
const notScreens = [
  "booking/ui/booking-bar.tsx",
  "navigation/navigation-rail.tsx",
  "ui/bottom-sheet.tsx",
  "ui/dialog.tsx",
  "updates/launch-update-screen.tsx",
];

describe("ScreenShown", () => {
  // Without it the analytics consent prompt never shows over that screen.
  test("is in every file that draws its own screen frame", () => {
    const frames = readdirSync(sourceDir, { recursive: true, encoding: "utf8" })
      .map((path) => relative(sourceDir, join(sourceDir, path)))
      .map((path) => path.split(sep).join("/"))
      .filter(
        (path) =>
          path.endsWith(".tsx") &&
          !path.endsWith(".test.tsx") &&
          !path.includes("/gallery/") &&
          !notScreens.includes(path)
      )
      .map((path) => ({
        path,
        source: readFileSync(join(sourceDir, path), "utf8"),
      }))
      .filter(({ source }) => /<(ScrollView|SafeAreaView)\b/.test(source));
    expect(frames.length).toBeGreaterThan(0);
    expect(
      frames
        .filter(({ source }) => !source.includes("<ScreenShown />"))
        .map(({ path }) => path)
    ).toEqual([]);
  });
});
