import "@/shared/testing/workspace-test-env";

import { expect, test } from "bun:test";
import { GET } from "./route";

test("serves mobile compatibility floors without requiring authentication", async () => {
  const response = await GET(
    new Request("https://deskohub.test/api/v1/config")
  );

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toMatchObject({
    mobile: {
      minSupportedVersionCode: 0,
      minSupportedJsApiVersion: 0,
    },
  });
});
