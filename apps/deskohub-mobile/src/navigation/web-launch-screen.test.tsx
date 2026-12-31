import { beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { brandLogoMark } from "@deskohub/brand-tokens";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { clientRoot } from "../testing/client-root";
import { color } from "../ui/tokens";

const template = await readFile(
  join(import.meta.dir, "../../public/index.html"),
  "utf8"
);

// Registers the DOM; the app itself renders into the page's own #root.
clientRoot();

const launchScreen = () => document.getElementById("launch-screen");

describe("the web page's launch screen", () => {
  let show: (screen: ReactNode) => Promise<void>;

  beforeEach(() => {
    const page = new DOMParser().parseFromString(template, "text/html");
    document.body.innerHTML = page.body.innerHTML;
    const handoff = document.getElementById("launch-screen-handoff");
    new Function(handoff?.textContent ?? "")();
    const root = createRoot(document.getElementById("root") as HTMLElement);
    show = (screen) => act(async () => root.render(screen));
  });

  test("is a named busy state outside the app's root, in the brand's logo and navy", () => {
    const screen = launchScreen();
    expect(screen?.getAttribute("role")).toBe("progressbar");
    expect(screen?.getAttribute("aria-label")).toBeTruthy();
    expect(screen?.closest("#root")).toBeNull();
    expect(screen?.querySelector("path")?.getAttribute("d")).toBe(
      brandLogoMark.path
    );
    expect(template).toContain(`background: ${color.navy.toLowerCase()};`);
  });

  test("stays while the app has mounted but draws no screen", async () => {
    await show(null);
    await show(
      <div>
        <div />
      </div>
    );
    expect(launchScreen()).not.toBeNull();
  });

  test.each(["tablist", "navigation"])(
    "stays while only the %s has drawn, and leaves with its screen",
    async (role) => {
      const bar = <div role={role}>Tab</div>;
      await show(<div>{bar}</div>);
      expect(launchScreen()).not.toBeNull();
      await show(
        <div>
          {bar}
          <h1>Screen</h1>
        </div>
      );
      expect(launchScreen()).toBeNull();
    }
  );

  test("keeps working for the app's later updates once it has left", async () => {
    await show(<h1>Screen</h1>);
    expect(launchScreen()).toBeNull();
    await show(<h1>Next screen</h1>);
    expect(document.getElementById("root")?.textContent).toBe("Next screen");
  });
});
