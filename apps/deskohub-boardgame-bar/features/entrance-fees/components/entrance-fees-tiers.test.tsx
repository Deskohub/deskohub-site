import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { renderOnLocaleRoute } from "@/features/gallery/components/gallery-render.test-utils";
import { getLocale, setLocale } from "@/features/i18n";
import { setBoardgameTestEnv } from "@/shared/testing/boardgame-test-env";

setBoardgameTestEnv();

let EntranceFeesTiers: typeof import("./entrance-fees-tiers").EntranceFeesTiers;

beforeAll(async () => {
  mock.module("server-only", () => ({}));
  ({ EntranceFeesTiers } = await import("./entrance-fees-tiers"));
});

const initialLocale = getLocale();

afterEach(() => {
  setLocale(initialLocale, { reload: false });
});

describe("EntranceFeesTiers", () => {
  test("wraps the pricing table in a horizontally scrollable container with compact mobile cell padding", () => {
    setLocale("en-US", { reload: false });
    const html = renderOnLocaleRoute(<EntranceFeesTiers />);

    expect(html).toContain("overflow-x-auto");
    expect(html).not.toContain("overflow-hidden rounded-lg");
    expect(html).toMatch(/px-[23](?:\.5)?\s+sm:px-6/);
  });
});
