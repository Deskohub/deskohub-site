import { describe, expect, test } from "bun:test";
import {
  acceptInit,
  browserAcceptHeaders,
  programAcceptHeaders,
} from "@/features/email-links/accept-headers.test-utils";
import { GET, HEAD, POST } from "./route";

describe("unknown API path", () => {
  test("answers with a JSON not-found error", async () => {
    const response = await GET(
      new Request("https://workspace.example/api/does-not-exist")
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toMatchObject({ code: "not_found" });
  });

  test("answers every method the same way", async () => {
    const response = await POST(
      new Request("https://workspace.example/api/nope", { method: "POST" })
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "not_found" });
  });
});

describe("the start of an address in our emails", () => {
  const emailLinks = [
    ["/api", "sign-in"],
    ["/api/auth", "sign-in"],
    ["/api/email-campaigns/unsub", "email-settings"],
  ] as const;
  const request = (path: string, init: RequestInit) =>
    new Request(`https://workspace.example${path}`, init);

  test.each(emailLinks)(
    "opens a page for a person at %p",
    async (path, kind) => {
      for (const accept of browserAcceptHeaders) {
        const response = await GET(request(path, acceptInit(accept)));
        expect(response.status).toBe(303);
        expect(
          new URL(response.headers.get("location") ?? "").pathname
        ).toEndWith(`/link-problem/${kind}`);
      }
    }
  );

  test.each(emailLinks)("stays JSON for a program at %p", async (path) => {
    for (const accept of programAcceptHeaders) {
      const response = await GET(request(path, acceptInit(accept)));
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: "not_found" });
    }
    const page = acceptInit("text/html");
    for (const answer of [
      HEAD(request(path, { ...page, method: "HEAD" })),
      POST(request(path, { ...page, method: "POST" })),
      GET(request(`${path}/other`, page)),
    ]) {
      expect((await answer).status).toBe(404);
    }
  });
});
