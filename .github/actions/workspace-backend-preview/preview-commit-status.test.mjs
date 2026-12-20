import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  readPreviewCommitStatus, readPreviewStatusEvidence, writePreviewCommitStatus, writePreviewStatusEvidence,
} from "./preview-commit-status.mjs";
import {
  defaultBefore,
  desiredFor,
  githubToken,
  headSha,
  json,
  paths,
  postUrl,
  runUrl,
  status,
  statusesUrl,
  statusFixture,
  statusToken,
} from "./preview-commit-status.test-utils.mjs";

const consoleMethods = ["log", "info", "warn", "error", "debug", "trace"];
let logged;
let saved;
let savedFetch;
let globalFetches;
beforeEach(() => {
  logged = [];
  globalFetches = 0;
  saved = consoleMethods.map((name) => console[name]);
  for (const name of consoleMethods) console[name] = (...args) => logged.push(args);
  savedFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    globalFetches++;
    throw new Error("global fetch");
  };
});
afterEach(() => {
  consoleMethods.forEach((name, index) => { console[name] = saved[index]; });
  globalThis.fetch = savedFetch;
  assert.deepEqual(logged, []);
  assert.equal(globalFetches, 0);
});

const readPath = `GET commits/${headSha}/statuses?per_page=100`;
const postPath = `POST statuses/${headSha}`;

describe("readPreviewCommitStatus", () => {
  test("returns the newest Workspace E2E status, frozen, ignoring other contexts", async () => {
    const fixture = statusFixture();
    const result = await readPreviewCommitStatus(fixture.readInput);
    assert.deepEqual(result, defaultBefore());
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(paths(fixture), [readPath]);
    const [{ url, init }] = fixture.calls;
    assert.equal(url, statusesUrl);
    assert.equal(init.headers.Authorization, `Bearer ${githubToken}`);
  });

  test("returns null for a complete list without a Workspace E2E status", async () => {
    for (const statuses of [[], [status(3, "2026-12-01T10:00:00Z", { context: "Workspace E2E allocation" })]]) {
      const fixture = statusFixture();
      fixture.state.statuses = statuses;
      assert.equal(await readPreviewCommitStatus(fixture.readInput), null);
    }
  });

  test("accepts equal timestamps only with descending IDs", async () => {
    const fixture = statusFixture();
    fixture.state.statuses = [status(5, "2026-12-01T10:00:00Z", { state: "success" }), status(4, "2026-12-01T10:00:00Z")];
    assert.equal((await readPreviewCommitStatus(fixture.readInput)).id, "5");
    fixture.state.statuses.reverse();
    assert.equal(await readPreviewCommitStatus(fixture.readInput), undefined);
  });

  const unreadable = {
    "a paginated reply": () => json([], { headers: { link: '<https://api.github.com/x?page=2>; rel="next"' } }),
    "a non-200 reply": () => json([], { status: 404 }),
    "a redirected reply": () => {
      const response = json([]);
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    },
    "a reply for another URL": () => {
      const response = json([]);
      Object.defineProperty(response, "url", { value: `${statusesUrl}&page=2` });
      return response;
    },
    "invalid JSON": () => json("[{"),
    "an object": () => json({ statuses: [] }),
    "a transport failure": () => { throw new TypeError("network"); },
    "a non-Response": () => ({ status: 200 }),
  };
  for (const [name, reply] of Object.entries(unreadable)) {
    test(`refuses ${name}`, async () => {
      const fixture = statusFixture();
      fixture.hooks.read = reply;
      assert.equal(await readPreviewCommitStatus(fixture.readInput), undefined);
      assert.equal(fixture.calls.length, 1);
    });
  }

  const malformed = {
    "100 rows": (list) => Array.from({ length: 100 }, (_, index) => status(1000 - index, "2026-12-01T09:00:00Z", { context: "ci" })),
    "a string ID": (list) => { list[1].id = "20"; },
    "a zero ID": (list) => { list[0].id = 0; },
    "a fractional ID": (list) => { list[2].id = 15.5; },
    "a duplicate ID": (list) => { list[2].id = 20; },
    "a missing created_at": (list) => { delete list[3].created_at; },
    "a non-UTC created_at": (list) => { list[0].created_at = "2026-12-01T10:03:00+00:00"; },
    "an impossible date": (list) => { list[0].created_at = "2026-02-30T10:03:00Z"; },
    "ascending dates": (list) => { list[3].created_at = "2026-12-01T11:00:00Z"; },
    "a non-string context": (list) => { list[2].context = null; },
    "a lowercase spelling": (list) => { list[0].context = "workspace e2e"; },
    "a spaced spelling": (list) => { list[0].context = "Workspace  E2E"; },
    "a hyphenated spelling": (list) => { list[0].context = "Workspace-E2E"; },
    "a padded spelling": (list) => { list[0].context = " Workspace E2E"; },
    "another creator": (list) => { list[1].creator = { login: "octo-dev" }; },
    "a missing creator": (list) => { delete list[3].creator; },
    "an unknown state": (list) => { list[1].state = "neutral"; },
    "a long description": (list) => { list[1].description = "x".repeat(141); },
    "a control character": (list) => { list[1].description = "passed\n"; },
    "a numeric description": (list) => { list[3].description = 7; },
    "another repository's run": (list) => { list[1].target_url = "https://github.com/Deskohub/other/actions/runs/5"; },
    "a job URL": (list) => { list[1].target_url = `${runUrl(5)}/job/6`; },
    "a trailing slash": (list) => { list[3].target_url = `${runUrl(5)}/`; },
    "an HTTP URL": (list) => { list[1].target_url = runUrl(5).replace("https:", "http:"); },
    "a noncanonical run ID": (list) => { list[1].target_url = runUrl("05"); },
    "a newest status without a URL": (list) => { list[1].target_url = null; },
    "a newest status without a description": (list) => { list[1].description = null; },
    "a non-object row": (list) => { list.push(null); },
  };
  for (const [name, change] of Object.entries(malformed)) {
    test(`refuses a list with ${name}`, async () => {
      const fixture = statusFixture();
      const replaced = change(fixture.state.statuses);
      if (replaced) fixture.state.statuses = replaced;
      assert.equal(await readPreviewCommitStatus(fixture.readInput), undefined);
      assert.equal(fixture.calls.length, 1);
    });
  }

  test("ignores malformed fields of unrelated contexts but not their IDs or dates", async () => {
    const fixture = statusFixture();
    Object.assign(fixture.state.statuses[2], { state: "odd", creator: null, target_url: "javascript:x", description: 3 });
    assert.deepEqual(await readPreviewCommitStatus(fixture.readInput), defaultBefore());
  });

  const refusedInputs = {
    "no input": () => undefined,
    "a missing field": (input) => { delete input.request; },
    "an extra field": (input) => { input.extra = 1; },
    "a getter": (input) => {
      const { githubToken: token } = input;
      delete input.githubToken;
      Object.defineProperty(input, "githubToken", { get: () => token, enumerable: true, configurable: true });
    },
    "a proxy input": (input) => new Proxy(input, {}),
    "an inherited field": (input) => Object.assign(Object.create({ request: input.request }), { desired: input.desired, githubToken }),
    "a proxy inside desired": (input) => { input.desired.version = new Proxy(input.desired.version, {}); },
    "a noncanonical desired": (input) => { input.desired.version.image_tag = "other"; },
    "a dependabot ref": (input) => { input.desired = desiredFor({ head_ref: "dependabot/npm/x" }); },
    "a malformed token": (input) => { input.githubToken = "bad token"; },
    "no transport": (input) => { input.request = undefined; },
  };
  for (const [name, change] of Object.entries(refusedInputs)) {
    test(`refuses ${name} before any request`, async () => {
      const fixture = statusFixture();
      const input = change(fixture.readInput) ?? (name === "no input" ? undefined : fixture.readInput);
      assert.equal(await readPreviewCommitStatus(input), undefined);
      assert.deepEqual(fixture.calls, []);
    });
  }

  test("snapshots the input before reading", async () => {
    const fixture = statusFixture();
    const { readInput } = fixture;
    fixture.hooks.read = () => {
      readInput.desired = desiredFor({ head_sha: "b".repeat(40) });
      readInput.githubToken = "synthetic-other";
    };
    assert.deepEqual(await readPreviewCommitStatus(readInput), defaultBefore());
    assert.equal(fixture.calls[0].url, statusesUrl);
  });
});

describe("writePreviewStatusEvidence", () => {
  test("binds the confirmed status to the exact response and preceding history", async () => {
    const f = statusFixture();
    const before = await readPreviewStatusEvidence(f.readInput);
    const accepted = await writePreviewStatusEvidence(f.writeInput, before.digest);
    assert.ok(Object.isFrozen(accepted));
    assert.ok(Object.isFrozen(accepted.status));
    const after = await readPreviewStatusEvidence(f.readInput);
    assert.deepEqual(accepted, after.history[0]);
    assert.deepEqual(accepted.status, after.before);
    assert.equal(accepted.beforeDigest, before.digest);
    f.state.statuses[0].created_at = "2026-12-01T10:05:01Z";
    const changed = await readPreviewStatusEvidence(f.readInput);
    assert.deepEqual(changed.before, accepted.status);
    assert.notEqual(changed.history[0].digest, accepted.digest);
  });

  test("detects an earlier status changing behind the same visible result before authorization", async () => {
    const f = statusFixture();
    const before = await readPreviewStatusEvidence(f.readInput);
    f.state.statuses.at(-1).created_at = "2026-12-01T10:00:59Z";
    assert.deepEqual(await readPreviewCommitStatus(f.readInput), before.before);
    for (const digest of [undefined, null, {}, before.digest]) {
      assert.equal(await writePreviewStatusEvidence(f.writeInput, digest), undefined);
    }
    assert.equal(f.authorizations(), 0);
    assert.equal(f.posts.length, 0);
  });
});

describe("writePreviewCommitStatus", () => {
  test("publishes one authorized status and returns it once read back", async () => {
    const fixture = statusFixture();
    const result = await writePreviewCommitStatus(fixture.writeInput);
    const expected = {
      id: "900",
      state: "success",
      description: "Protected preview E2E passed [flows: payments,admin]",
      target_url: runUrl(777),
    };
    assert.deepEqual(result, expected);
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(paths(fixture), [readPath, readPath, postPath, readPath]);
    assert.equal(fixture.authorizations(), 1);
    const [{ url, init }] = fixture.posts;
    assert.equal(url, postUrl);
    assert.deepEqual(Object.keys(init).sort(), ["body", "headers", "method", "redirect", "signal"]);
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual(init.headers, {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${statusToken}`,
      "Content-Type": "application/json",
      "User-Agent": "Deskohub-Workspace-Preview",
      "X-GitHub-Api-Version": "2026-03-10",
    });
    assert.equal(init.body, JSON.stringify({
      state: "success",
      target_url: runUrl(777),
      description: expected.description,
      context: "Workspace E2E",
    }));
    assert.deepEqual(await readPreviewCommitStatus(fixture.readInput), expected);
  });

  test("keeps the read and status tokens apart", async () => {
    const fixture = statusFixture();
    assert.ok(await writePreviewCommitStatus(fixture.writeInput));
    for (const { init } of fixture.calls) {
      const expected = init.method === "POST" ? statusToken : githubToken;
      assert.equal(init.headers.Authorization, `Bearer ${expected}`);
      assert.equal(JSON.stringify(init).includes(init.method === "POST" ? githubToken : statusToken), false);
    }
  });

  test("publishes a failure, an all-flow pass and a skip over no prior status", async () => {
    const cases = [
      [{ kind: "failed", flows: "admin" }, "failure", "Protected preview E2E failed [flows: admin]"],
      [{ kind: "passed", flows: "all" }, "success", "Protected preview E2E passed"],
      [{ kind: "skipped-none", flows: "none" }, "success", "Protected preview E2E skipped [flows: none]"],
    ];
    for (const [change, state, description] of cases) {
      const fixture = statusFixture();
      fixture.state.statuses = fixture.state.statuses.filter((row) => row.context !== "Workspace E2E");
      const result = await writePreviewCommitStatus({ ...fixture.writeInput, ...change, before: null });
      assert.deepEqual(result, { id: "900", state, description, target_url: runUrl(777) });
      assert.equal(fixture.posts.length, 1);
    }
  });

  test("leaves an unchanged verdict from the same run alone", async () => {
    const fixture = statusFixture();
    fixture.writeInput.before = {
      ...defaultBefore(),
      state: "success",
      description: "Protected preview E2E passed [flows: payments,admin]",
      target_url: runUrl(777),
    };
    assert.equal(await writePreviewCommitStatus(fixture.writeInput), undefined);
    assert.deepEqual(fixture.calls, []);
    assert.equal(fixture.authorizations(), 0);
  });

  const refusedInputs = {
    "an extra field": (input) => { input.extra = 1; },
    "a missing field": (input) => { delete input.before; },
    "a proxy input": (input) => new Proxy(input, {}),
    "a getter": (input) => {
      const { kind } = input;
      delete input.kind;
      Object.defineProperty(input, "kind", { get: () => kind, enumerable: true, configurable: true });
    },
    "the same token twice": (input) => { input.statusToken = input.githubToken; },
    "a malformed status token": (input) => { input.statusToken = ""; },
    "no authorization": (input) => { input.authorize = true; },
    "no transport": (input) => { input.request = null; },
    "a noncanonical desired": (input) => { input.desired.resources.pr_number = "42"; },
    "a dependabot ref": (input) => { input.desired = desiredFor({ head_ref: "dependabot/npm/x" }); },
    "an unknown kind": (input) => { input.kind = "restored"; },
    "an inherited kind": (input) => { input.kind = "toString"; },
    "a pass with no flows": (input) => { input.flows = "none"; },
    "a failure with no flows": (input) => { input.kind = "failed"; input.flows = "none"; },
    "a skip with flows": (input) => { input.kind = "skipped-none"; },
    "noncanonical flows": (input) => { input.flows = "admin,payments"; },
    "unknown flows": (input) => { input.flows = "payments,unknown"; },
    "an empty flow list": (input) => { input.flows = ""; },
    "a zero run ID": (input) => { input.runId = "0"; },
    "a padded run ID": (input) => { input.runId = "0777"; },
    "a numeric run ID": (input) => { input.runId = 777; },
    "a run URL": (input) => { input.runId = runUrl(777); },
    "a numeric before ID": (input) => { input.before.id = 20; },
    "an extra before field": (input) => { input.before.created_at = "2026-12-01T10:02:00Z"; },
    "a before without a URL": (input) => { input.before.target_url = null; },
    "a before in another repository": (input) => { input.before.target_url = "https://github.com/x/y/actions/runs/1"; },
    "a before with an unknown state": (input) => { input.before.state = "neutral"; },
    "a proxy before": (input) => { input.before = new Proxy(input.before, {}); },
    "an undefined before": (input) => { input.before = undefined; },
  };
  for (const [name, change] of Object.entries(refusedInputs)) {
    test(`refuses ${name} before any request`, async () => {
      const fixture = statusFixture();
      const input = change(fixture.writeInput) ?? fixture.writeInput;
      assert.equal(await writePreviewCommitStatus(input), undefined);
      assert.deepEqual(fixture.calls, []);
      assert.equal(fixture.authorizations(), 0);
    });
  }

  test("refuses when the history no longer matches before", async () => {
    const changes = [
      (list) => { list.unshift(status(40, "2026-12-01T10:04:00Z", { state: "failure" })); },
      (list) => { list[1].description = "Protected preview E2E partial; more flows required"; },
      (list) => list.filter((row) => row.context !== "Workspace E2E"),
    ];
    for (const change of changes) {
      const fixture = statusFixture();
      fixture.state.statuses = change(fixture.state.statuses) ?? fixture.state.statuses;
      assert.equal(await writePreviewCommitStatus(fixture.writeInput), undefined);
      assert.deepEqual(paths(fixture), [readPath]);
      assert.equal(fixture.authorizations(), 0);
    }
    const fixture = statusFixture();
    assert.equal(await writePreviewCommitStatus({ ...fixture.writeInput, before: null }), undefined);
    assert.equal(fixture.authorizations(), 0);
  });

  test("refuses an unreadable first list", async () => {
    const fixture = statusFixture();
    fixture.hooks.read = () => json([], { headers: { link: '<x>; rel="next"' } });
    assert.equal(await writePreviewCommitStatus(fixture.writeInput), undefined);
    assert.equal(fixture.authorizations(), 0);
    assert.equal(fixture.posts.length, 0);
  });

  // The caller's decision covers ownership: another PR on the same SHA, a
  // moved ref or a lost lease must answer anything but `true`.
  const declined = {
    "a sibling PR on the same SHA": () => false,
    "a moved ref": () => undefined,
    "a truthy non-true answer": () => "true",
    "a failing decision": () => { throw new Error("lease lost"); },
    "a rejected decision": () => Promise.reject(new Error("other ref")),
  };
  for (const [name, answer] of Object.entries(declined)) {
    test(`never posts after ${name}`, async () => {
      const fixture = statusFixture();
      fixture.hooks.authorize = answer;
      assert.equal(await writePreviewCommitStatus(fixture.writeInput), undefined);
      assert.deepEqual(paths(fixture), [readPath]);
      assert.equal(fixture.authorizations(), 1);
    });
  }

  test("refuses a race between the decision and the post", async () => {
    const races = {
      "a new Workspace E2E status": ({ statuses }) => {
        statuses.unshift(status(41, "2026-12-01T10:04:00Z", { state: "success", description: "Protected preview E2E passed" }));
      },
      "a changed older status": ({ statuses }) => { statuses[3].state = "error"; },
      "a paginated second list": () => json([], { headers: { link: '<x>; rel="next"' } }),
    };
    for (const [, race] of Object.entries(races)) {
      const fixture = statusFixture();
      fixture.hooks.read = (index, state) => (index === 1 ? race(state) : undefined);
      assert.equal(await writePreviewCommitStatus(fixture.writeInput), undefined);
      assert.deepEqual(paths(fixture), [readPath, readPath]);
    }
  });

  test("tolerates unrelated statuses arriving between reads", async () => {
    const fixture = statusFixture();
    fixture.hooks.read = (index, state) => {
      if (index === 1) state.statuses.unshift(status(50, "2026-12-01T10:04:00Z", { context: "Vercel", creator: { login: "vercel[bot]" } }));
    };
    assert.equal((await writePreviewCommitStatus(fixture.writeInput)).id, "900");
  });

  const replies = {
    "a lost reply": () => { throw new TypeError("socket hang up"); },
    "an aborted reply": () => Promise.reject(new DOMException("timeout", "TimeoutError")),
    "a 200 reply": (init, created) => json(created),
    "a 422 reply": () => json({ message: "Validation Failed" }, { status: 422 }),
    "a redirected reply": (init, created) => {
      const response = json(created, { status: 201 });
      Object.defineProperty(response, "redirected", { value: true });
      return response;
    },
    "a reply from another URL": (init, created) => {
      const response = json(created, { status: 201 });
      Object.defineProperty(response, "url", { value: `${postUrl}/x` });
      return response;
    },
    "a non-Response": () => ({ status: 201 }),
    "unparseable JSON": () => json("{", { status: 201 }),
    "an oversized reply": (init, created) => json({ ...created, padding: "x".repeat(70 * 1024) }, { status: 201 }),
    "an error field": (init, created) => json({ ...created, error: "partial" }, { status: 201 }),
    "another description": (init, created) => json({ ...created, description: "Protected preview E2E passed" }, { status: 201 }),
    "another state": (init, created) => json({ ...created, state: "pending" }, { status: 201 }),
    "another URL": (init, created) => json({ ...created, target_url: runUrl(778) }, { status: 201 }),
    "another context": (init, created) => json({ ...created, context: "Workspace E2E allocation" }, { status: 201 }),
    "another creator": (init, created) => json({ ...created, creator: { login: "octo-dev" } }, { status: 201 }),
    "a string ID": (init, created) => json({ ...created, id: "900" }, { status: 201 }),
    "a reused ID": (init, created) => json({ ...created, id: 15 }, { status: 201 }),
    "a malformed creation time": (init, created) => json({ ...created, created_at: "yesterday" }, { status: 201 }),
    "an older creation time": (init, created) => json({ ...created, created_at: "2026-12-01T10:00:00Z" }, { status: 201 }),
  };
  for (const [name, reply] of Object.entries(replies)) {
    test(`posts once and refuses ${name}`, async () => {
      const fixture = statusFixture();
      fixture.hooks.post = reply;
      assert.equal(await writePreviewCommitStatus(fixture.writeInput), undefined);
      assert.deepEqual(paths(fixture), [readPath, readPath, postPath]);
      assert.equal(fixture.posts.length, 1);
    });
  }

  test("refuses a read-back that does not confirm the reply", async () => {
    const mismatches = {
      "a later Workspace E2E status": (index, state) => {
        if (index === 2) state.statuses.unshift(status(950, "2026-12-01T10:06:00Z", { state: "failure", description: "Protected preview E2E failed" }));
      },
      "a changed former status": (index, state) => { if (index === 2) state.statuses[2].description = "Protected preview E2E restored"; },
      "a removed former status": (index, state) => { if (index === 2) state.statuses.splice(4, 1); },
      "a missing created status": (index, state) => { if (index === 2) state.statuses.shift(); },
      "an unreadable list": (index) => (index === 2 ? json([], { status: 502 }) : undefined),
    };
    for (const [, mismatch] of Object.entries(mismatches)) {
      const fixture = statusFixture();
      fixture.hooks.read = mismatch;
      assert.equal(await writePreviewCommitStatus(fixture.writeInput), undefined);
      assert.deepEqual(paths(fixture), [readPath, readPath, postPath, readPath]);
    }
  });

  test("snapshots the input before any request", async () => {
    const fixture = statusFixture();
    const { writeInput } = fixture;
    fixture.hooks.read = (index) => {
      if (index === 0) Object.assign(writeInput, { runId: "1", kind: "failed", statusToken: githubToken, before: null });
    };
    assert.equal((await writePreviewCommitStatus(writeInput)).target_url, runUrl(777));
    assert.equal(fixture.posts[0].init.headers.Authorization, `Bearer ${statusToken}`);
  });
});

test("the last decision follows the final read and requires affirmative permission", async () => {
  for (const answer of [true, false, "true", undefined, () => Promise.reject(new Error("revoked"))]) {
    const f = statusFixture();
    let seen;
    const recheck = async () => {
      seen = paths(f);
      return typeof answer === "function" ? answer() : answer;
    };
    const result = await writePreviewCommitStatus({ ...f.writeInput, recheck });
    assert.deepEqual(seen, [readPath, readPath]);
    assert.equal(f.posts.length, answer === true ? 1 : 0);
    assert.equal(!!result, answer === true);
  }
  const f = statusFixture();
  assert.equal(await writePreviewCommitStatus({ ...f.writeInput, recheck: null }), undefined);
  assert.deepEqual(f.calls, []);
});
