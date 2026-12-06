import { describe, expect, test } from "bun:test";
import { GET, POST } from "./route";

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
