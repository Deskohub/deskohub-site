import assert from "node:assert/strict";
import { test } from "node:test";
import { readGitHubEvidence } from "./github-evidence.mjs";

test("GitHub evidence never sends credentials outside the repository", async () => {
  let calls = 0;
  for (const path of ["https://example.invalid/", "../x", "/repos/Deskohub/deskohub-site-more/pulls"]) {
    await assert.rejects(readGitHubEvidence(() => { calls++; }, "synthetic-token", path));
  }
  assert.equal(calls, 0);
});
