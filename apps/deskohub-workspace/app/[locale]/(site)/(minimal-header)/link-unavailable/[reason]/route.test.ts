import "@/shared/testing/workspace-test-env";

import { describe, expect, test } from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { GET } from "./route";

const open = (locale: string, reason: string) =>
  GET(new Request("https://workspace.example/"), {
    params: Promise.resolve({ locale, reason }),
  });

describe("the page for a link we can't check", () => {
  test.each([
    ["busy", 429],
    ["outage", 503],
  ])("answers %s with %i in every language", async (reason, status) => {
    for (const locale of supportedLocales) {
      const response = await open(locale, reason);
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("retry-after")).toBe("60");
      const page = await response.text();
      expect(page).toContain(`<html lang="${locale}">`);
      expect(page).toContain(`href="/${locale}/contact"`);
      expect(page).not.toContain("<script");
    }
  });

  test("knows no other reason or language", async () => {
    expect((await open("en-US", "other")).status).toBe(404);
    expect((await open("xx-XX", "busy")).status).toBe(404);
  });
});
