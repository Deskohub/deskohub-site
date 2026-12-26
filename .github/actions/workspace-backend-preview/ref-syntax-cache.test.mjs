import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { canonicalRef } from "./target.mjs";
import { describePreviewRequest } from "../workspace-e2e-flows/preview-request.mjs";

const repo = { full_name: "Deskohub/deskohub-site", id: 1015951989, owner: { id: 361691508 } };
const env = {
  GITHUB_REPOSITORY: repo.full_name,
  GITHUB_REPOSITORY_ID: String(repo.id),
  GITHUB_REPOSITORY_OWNER_ID: String(repo.owner.id),
  PR_NUMBER: "42",
};
const pr = (ref, overrides = {}) => ({
  number: 42,
  state: "open",
  draft: false,
  user: { login: "author", type: "User" },
  base: { ref: "main", repo },
  head: { ref, sha: "a".repeat(40), repo },
  body: "## E2E flows\n- admin\n",
  labels: [],
  ...overrides,
});

// Node runs this file in its own process. Restore PATH even if a check fails.
// The wrapper records only the call count. Git itself checks the ref arguments.
function countingGit(t) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-ref-cache-test-"));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });
  const wrapper = join(dir, "git");
  const calls = wrapper + ".calls";
  const offline = wrapper + ".offline";
  writeFileSync(calls, "");
  writeFileSync(wrapper, `#!/bin/sh
set -eu
printf x >> "$0.calls"
test ! -f "$0.offline" || exit 1
export PATH="\${PATH#*:}"
exec git "$@"
`);
  chmodSync(wrapper, 0o755);
  process.env.PATH = dir + ":" + path;
  return {
    calls: () => readFileSync(calls).length,
    fail: () => writeFileSync(offline, ""),
    recover: () => rmSync(offline),
    missing: () => { process.env.PATH = calls; },
    restore: () => { process.env.PATH = dir + ":" + path; },
  };
}

const checkRequest = ref => describePreviewRequest(pr(ref), env).ok;
for (const check of [canonicalRef, checkRequest]) {
  test(check.name + " reuses only successful primitive branch checks and bounds the working set", t => {
    const git = countingGit(t);
    const hot = "feat/pr-a";
    const cold = "feat/pr-b";
    for (let i = 0; i < 15; i++) {
      assert.equal(check(hot), true);
      assert.equal(check(cold), true);
    }
    for (const value of [new String(hot), { toString: () => hot }, null, undefined, 42,
      "feat/bad\0ref", "@{-1}", "main@{0}", "@{u}"]) {
      assert.equal(check(value), false);
    }
    assert.equal(git.calls(), 2);

    for (let i = 0; i < 64; i++) {
      assert.equal(check(hot), true);
      assert.equal(check("feat/batch-" + i), true);
    }
    assert.equal(git.calls(), 66);
    assert.equal(check(cold), true);
    assert.equal(git.calls(), 67);
    for (let i = 0; i < 2; i++) assert.equal(check("feat/bad..ref"), false);
    assert.equal(git.calls(), 69);

    git.fail();
    assert.equal(check("toString"), false);
    assert.equal(check("feat/transient"), false);
    assert.equal(check("feat/transient"), false);
    assert.equal(git.calls(), 72);
    git.recover();
    assert.equal(check("feat/transient"), true);
    git.missing();
    assert.equal(check("feat/no-git"), false);
    git.restore();
    assert.equal(check("feat/no-git"), true);
    assert.equal(git.calls(), 74);
  });
}

const candidates = [
  "a",
  "feat/backend-pilot",
  "release/v1.2_3-rc.1",
  "0-numeric-start",
  "a".repeat(200),
  "a".repeat(201),
  "a".repeat(255),
  "a".repeat(256),
  "feat/lock.txt",
  "heads/foo",
  "feat/$(touch-pwned)",
  "feat/a+b=c,d",
  "feat/a@b",
  "feat/@b",
  "feat/{brace}",
  "_leading-underscore",
  "-leading-dash",
  "-",
  "--help",
  ".leading-dot",
  "/leading-slash",
  "feat/bad..ref",
  "a/../b",
  "feat//double",
  "feat/",
  "feat.",
  "feat/.hidden",
  "feat.lock",
  "feat.lock/sub",
  "a/b.lock",
  "feat/space name",
  "feat/a~1",
  "feat/a^1",
  "feat/a:b",
  "feat/a?b",
  "feat/a*b",
  "feat/a[b",
  "feat/a\\b",
  "feat/bad\0ref",
  "feat/@{0}",
  "@{-1}",
  "refs/heads/feat",
  "refs/tags/v1",
  "main",
  "e2e/nightly",
  "HEAD",
  "MERGE_HEAD",
  "FETCH_HEAD",
  "ORIG_HEAD",
  "REBASE_HEAD",
  "REVERT_HEAD",
  "CHERRY_PICK_HEAD",
  "BISECT_HEAD",
  "AUTO_MERGE",
  "",
];

const branchRefPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const canonicalReserved = new Set([
  "main",
  "HEAD",
  "e2e/nightly",
  "AUTO_MERGE",
  "BISECT_HEAD",
  "CHERRY_PICK_HEAD",
  "FETCH_HEAD",
  "MERGE_HEAD",
  "ORIG_HEAD",
  "REBASE_HEAD",
  "REVERT_HEAD",
]);
const previewReserved = new Set(["main", "e2e/nightly"]);


test("both sparse actions agree with Git within their own allowed branch syntax", () => {
  const valid = (...args) => spawnSync("git", ["check-ref-format", ...args], { stdio: "ignore" }).status === 0;
  for (const ref of candidates) {
    const canonical = branchRefPattern.test(ref) && !canonicalReserved.has(ref) &&
      !ref.startsWith("refs/") && valid("refs/heads/" + ref);
    const request = ref.length > 0 && ref.length <= 255 && !ref.startsWith("refs/") &&
      !ref.includes("\0") && !ref.includes("@{") && valid("--branch", ref) && !previewReserved.has(ref);
    for (let pass = 0; pass < 2; pass++) {
      assert.equal(canonicalRef(ref), canonical, ref);
      assert.equal(checkRequest(ref), request, ref);
    }
  }
});

test("reusing syntax still resolves the current PR and its requested flows", t => {
  const git = countingGit(t);
  const ref = "feat/active-demand";
  const request = overrides => describePreviewRequest(pr(ref, overrides), env);
  assert.equal(request({}).request.flows, "admin");
  assert.equal(request({ body: "## E2E flows\n- all\n" }).request.flows, "all");
  assert.equal(request({ body: "## E2E flows\n- none\n" }).reason, "no-demand");
  assert.equal(request({ state: "closed" }).reason, "pr-closed");
  assert.equal(git.calls(), 1);
});
