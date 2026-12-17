import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { readPreviewStatusOwner } from "./preview-status-owner.mjs";
import { ownerId, repositoryId } from "./target.mjs";

// A synthetic repository. Every value is a stub; nothing here reaches GitHub.
const githubToken = "stub-github-token";
const api = "https://api.github.com/repos/Deskohub/deskohub-site";
const headRef = "feature/status";
const headSha = "a".repeat(40);
const otherSha = "b".repeat(40);
const prUrl = `${api}/pulls/41`;
const branchUrl = `${api}/pulls?state=open&head=Deskohub%3Afeature%2Fstatus&per_page=1`;
const commitUrl = `${api}/commits/${headSha}/pulls?per_page=100`;

const desiredFor = (change = {}) =>
  desiredPreviewEnvironment({
    repository_id: repositoryId,
    pr_number: 41,
    head_sha: headSha,
    head_ref: headRef,
    ...change,
  });
const desired = desiredFor();

const repo = (change = {}) => ({ id: repositoryId, owner: { id: ownerId }, ...change });
const openPr = (change = {}) => ({
  number: 41,
  state: "open",
  draft: false,
  closed_at: null,
  merged: false,
  merged_at: null,
  user: { login: "octo-dev", type: "User" },
  base: { ref: "main", repo: repo() },
  head: { ref: headRef, sha: headSha, repo: repo() },
  ...change,
});
// List endpoints omit `merged`.
const listed = (change = {}) => {
  const { merged: _merged, ...pr } = openPr(change);
  return pr;
};
const sibling = (number, change = {}) =>
  listed({ number, head: { ref: `feature/sibling-${number}`, sha: headSha, repo: repo() }, ...change });
const closed = (number, change = {}) =>
  sibling(number, { state: "closed", closed_at: "2026-12-01T10:00:00Z", ...change });

const json = (value, init = {}) =>
  new Response(typeof value === "string" ? value : JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });

const serve = (value) => (typeof value === "function" ? value() : json(value));
const nth = (values, index) => values[Math.min(index, values.length - 1)];

/**
 * A stub GitHub. Each list holds the responses served in order for one URL;
 * the last repeats. Records every call, and serves 404 for any other URL.
 */
const github = ({ prs = [openPr()], branch = [[listed()]], commits = [[listed()]] } = {}) => {
  const calls = [];
  const reads = new Map();
  const next = (url, values) => {
    const index = reads.get(url) ?? 0;
    reads.set(url, index + 1);
    return serve(nth(values, index));
  };
  const request = async (url, init) => {
    calls.push({ url, init });
    if (url === prUrl) return next(url, prs);
    if (url === branchUrl) return next(url, branch);
    if (url === commitUrl) return next(url, commits);
    return new Response("{}", { status: 404 });
  };
  return { calls, request };
};

const readWith = (stub, input = {}) =>
  readPreviewStatusOwner({ desired, githubToken, request: stub.request, ...input });
const urls = (stub) => stub.calls.map(({ url }) => url);
const fullSequence = [prUrl, branchUrl, prUrl, commitUrl, commitUrl, prUrl, branchUrl, prUrl];

describe("readPreviewStatusOwner", () => {
  test("answers unique after the open PR, two commit lists and the open PR agree", async () => {
    const stub = github();
    assert.equal(await readWith(stub), "unique");
    assert.deepEqual(urls(stub), fullSequence);
    for (const { init } of stub.calls) {
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.body, undefined);
      assert.equal(init.headers.Authorization, `Bearer ${githubToken}`);
      assert.ok(init.signal instanceof AbortSignal);
    }
  });

  test("ignores closed PRs and open PRs that moved past the SHA", async () => {
    const commits = [[
      closed(7),
      closed(8, { merged_at: "2026-12-01T10:00:00Z" }),
      listed(),
      sibling(9, { head: { ref: "feature/moved", sha: otherSha, repo: repo() } }),
      sibling(10, { draft: true, head: { ref: "feature/moved-draft", sha: otherSha, repo: repo() } }),
    ]];
    assert.equal(await readWith(github({ commits })), "unique");
  });

  test("answers shared when another open PR has the same head SHA", async () => {
    const cases = {
      ready: sibling(42),
      draft: sibling(42, { draft: true }),
      fork: sibling(42, { head: { ref: "patch", sha: headSha, repo: repo({ id: 1 }) } }),
      "deleted fork": sibling(42, { head: { ref: "patch", sha: headSha, repo: null } }),
      "other base": sibling(42, { base: { ref: "release", repo: repo() } }),
      dependabot: sibling(42, { user: { login: "dependabot[bot]", type: "Bot" } }),
    };
    for (const [name, other] of Object.entries(cases)) {
      for (const order of [[listed(), other], [other, listed()]]) {
        const stub = github({ commits: [order] });
        assert.equal(await readWith(stub), "shared", name);
        assert.deepEqual(urls(stub), fullSequence, name);
      }
    }
  });

  test("refuses untrusted inputs before any read", async () => {
    assert.equal(await readPreviewStatusOwner(), undefined);
    assert.equal(await readPreviewStatusOwner(null), undefined);
    assert.equal(await readPreviewStatusOwner({ desired, githubToken }), undefined);
    const cases = {
      "no desired": { desired: undefined },
      "extra field": { desired: { ...desired, extra: true } },
      "other environment": { desired: { ...desired, environment_id: "wp-000000-41" } },
      "uppercase sha": { desired: { ...desired, version: { ...desired.version, head_sha: "A".repeat(40) } } },
      "dependabot ref": { desired: desiredFor({ head_ref: "dependabot/npm/left-pad" }) },
      "no token": { githubToken: undefined },
      "bad token": { githubToken: "bad token" },
      "numeric token": { githubToken: 7 },
      "request object": { request: {} },
    };
    for (const [name, input] of Object.entries(cases)) {
      const stub = github();
      assert.equal(await readWith(stub, input), undefined, name);
      assert.equal(stub.calls.length, 0, name);
    }
  });

  test("refuses reserved head refs before any read", async () => {
    // The desired environment itself refuses reserved refs; a hand-built copy must too.
    for (const ref of ["main", "e2e/nightly"]) {
      const forged = { ...desired, branch: { ...desired.branch, head_ref: ref } };
      const stub = github();
      assert.equal(await readWith(stub, { desired: forged }), undefined, ref);
      assert.equal(stub.calls.length, 0, ref);
    }
  });

  test("refuses before the commit list when the open PR check fails", async () => {
    const cases = {
      closed: { prs: [openPr({ state: "closed", closed_at: "2026-12-01T10:00:00Z" })] },
      "moved head": { prs: [openPr({ head: { ref: headRef, sha: otherSha, repo: repo() } })] },
      "branch reused": { branch: [[listed({ number: 99 })]] },
      "branch shared": { branch: [[listed(), listed({ number: 99 })]] },
      "branch paginated": { branch: [() => json([listed()], { headers: { link: `<${api}/pulls?page=2>; rel="next"` } })] },
      "pr fails": { prs: [() => new Response("{}", { status: 502 })] },
    };
    for (const [name, change] of Object.entries(cases)) {
      const stub = github(change);
      assert.equal(await readWith(stub), undefined, name);
      assert.ok(!urls(stub).includes(commitUrl), name);
    }
  });

  test("refuses when this PR is missing from or ineligible in the commit list", async () => {
    const cases = {
      empty: [],
      "only a sibling": [sibling(42)],
      "only closed": [closed(7)],
      draft: [listed({ draft: true })],
      "missing draft": [listed({ draft: undefined })],
      "closed state": [listed({ state: "closed", closed_at: "2026-12-01T10:00:00Z" })],
      "closed_at set": [listed({ closed_at: "2026-12-01T10:00:00Z" })],
      "merged_at set": [listed({ merged_at: "2026-12-01T10:00:00Z" })],
      "moved head": [listed({ head: { ref: headRef, sha: otherSha, repo: repo() } })],
      "other head ref": [listed({ head: { ref: "feature/other", sha: headSha, repo: repo() } })],
      "fork head": [listed({ head: { ref: headRef, sha: headSha, repo: repo({ id: 1 }) } })],
      "head owner": [listed({ head: { ref: headRef, sha: headSha, repo: repo({ owner: { id: 1 } }) } })],
      "deleted head repo": [listed({ head: { ref: headRef, sha: headSha, repo: null } })],
      "other base": [listed({ base: { ref: "release", repo: repo() } })],
      "fork base": [listed({ base: { ref: "main", repo: repo({ id: 1 }) } })],
      "missing base": [listed({ base: undefined })],
      dependabot: [listed({ user: { login: "dependabot[bot]", type: "Bot" } })],
      "dependabot as user": [listed({ user: { login: "dependabot[bot]", type: "User" } })],
      "other bot": [listed({ user: { login: "renovate[bot]", type: "Bot" } })],
      "uppercase bot suffix": [listed({ user: { login: "Renovate[BOT]", type: "User" } })],
      "missing user": [listed({ user: undefined })],
      "organization user": [listed({ user: { login: "octo-org", type: "Organization" } })],
      "string number": [listed({ number: "41" })],
    };
    for (const [name, list] of Object.entries(cases)) {
      const stub = github({ commits: [list] });
      assert.equal(await readWith(stub), undefined, name);
      assert.deepEqual(urls(stub), [prUrl, branchUrl, prUrl, commitUrl], name);
    }
  });

  test("refuses malformed, contradictory or duplicated commit list entries", async () => {
    const cases = {
      "null entry": [listed(), null],
      "array entry": [listed(), [sibling(42)]],
      "zero number": [listed(), sibling(0)],
      "fractional number": [listed(), sibling(42.5)],
      "missing head": [listed(), sibling(42, { head: undefined })],
      "uppercase head sha": [listed(), sibling(42, { head: { ref: "x", sha: "A".repeat(40), repo: repo() } })],
      "short head sha": [listed(), sibling(42, { head: { ref: "x", sha: "abc", repo: repo() } })],
      "unknown state": [listed(), sibling(42, { state: "merged" })],
      "unknown state with timestamp": [listed(), closed(42, { state: "merged" })],
      "open with closed_at": [listed(), sibling(42, { closed_at: "2026-12-01T10:00:00Z" })],
      "open with merged_at": [listed(), sibling(42, { merged_at: "2026-12-01T10:00:00Z" })],
      "open without draft": [listed(), sibling(42, { draft: null })],
      "closed without closed_at": [listed(), closed(7, { closed_at: null })],
      "closed with bad closed_at": [listed(), closed(7, { closed_at: "2026-02-30T10:00:00Z" })],
      "duplicate this PR": [listed(), listed()],
      "duplicate sibling": [listed(), sibling(42), sibling(42)],
      "duplicate closed": [listed(), closed(7), closed(7, { closed_at: "2026-12-02T10:00:00Z" })],
    };
    for (const [name, list] of Object.entries(cases)) {
      const stub = github({ commits: [list] });
      assert.equal(await readWith(stub), undefined, name);
    }
  });

  test("refuses a paginated, oversized or malformed commit list response", async () => {
    const full = [listed(), ...Array.from({ length: 99 }, (_, index) => closed(100 + index))];
    const redirected = json([listed()]);
    Object.defineProperty(redirected, "redirected", { value: true });
    const cases = {
      "next link": () => json([listed()], { headers: { link: `<${api}/commits/${headSha}/pulls?page=2>; rel="next"` } }),
      "any link": () => json([listed()], { headers: { link: "invalid" } }),
      "full page": () => json(full),
      object: () => json({ items: [listed()] }),
      null: () => json(null),
      "not json": () => json("[,"),
      "invalid utf-8": () => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 }),
      oversized: () => json([listed()], { headers: { "content-length": String(2 * 1024 * 1024) } }),
      "oversized stream": () => json(JSON.stringify([{ ...listed(), pad: "x".repeat(1024 * 1024) }])),
      404: () => new Response("[]", { status: 404 }),
      502: () => new Response("[]", { status: 502 }),
      301: () => new Response(null, { status: 301, headers: { location: "https://example.test/" } }),
      redirected: () => redirected,
      "not a response": () => ({ status: 200, ok: true, json: async () => [listed()] }),
      throws: () => {
        throw new Error(`leak ${githubToken}`);
      },
    };
    for (const [name, response] of Object.entries(cases)) {
      for (const commits of [[response], [[listed()], response]]) {
        const stub = github({ commits });
        assert.equal(await readWith(stub), undefined, name);
        assert.ok(!urls(stub).slice(5).includes(prUrl), name);
      }
    }
  });

  test("accepts 99 associated PRs on one page", async () => {
    const commits = [[listed(), ...Array.from({ length: 98 }, (_, index) => closed(100 + index))]];
    assert.equal(await readWith(github({ commits })), "unique");
  });

  test("refuses when the two commit lists disagree", async () => {
    const cases = {
      "sibling appears": [[listed()], [listed(), sibling(42)]],
      "sibling leaves": [[listed(), sibling(42)], [listed()]],
      "sibling closes": [[listed(), sibling(42)], [listed(), closed(42)]],
      "sibling moves": [[listed(), sibling(42)], [listed(), sibling(42, { head: { ref: "x", sha: otherSha, repo: repo() } })]],
      "sibling leaves draft": [[listed(), sibling(42, { draft: true })], [listed(), sibling(42)]],
      "closed PR appears": [[listed()], [listed(), closed(7)]],
      "moved PR returns": [[listed(), sibling(9, { head: { ref: "x", sha: otherSha, repo: repo() } })], [listed(), sibling(9)]],
      "this PR becomes draft": [[listed()], [listed({ draft: true })]],
      "this PR disappears": [[listed()], [sibling(42)]],
    };
    for (const [name, commits] of Object.entries(cases)) {
      const stub = github({ commits });
      assert.equal(await readWith(stub), undefined, name);
      assert.deepEqual(urls(stub), [prUrl, branchUrl, prUrl, commitUrl, commitUrl], name);
    }
  });

  test("accepts the same commit list in another order", async () => {
    const commits = [[listed(), sibling(42), closed(7)], [closed(7), sibling(42), listed()]];
    assert.equal(await readWith(github({ commits })), "shared");
  });

  test("refuses when the final open PR check fails", async () => {
    const cases = {
      "closed after lists": { prs: [openPr(), openPr(), openPr({ state: "closed", closed_at: "2026-12-01T10:00:00Z", merged_at: null })] },
      "pushed after lists": { prs: [openPr(), openPr(), openPr({ head: { ref: headRef, sha: otherSha, repo: repo() } })] },
      "pushed at last read": { prs: [openPr(), openPr(), openPr(), openPr({ head: { ref: headRef, sha: otherSha, repo: repo() } })] },
      "branch reused after lists": { branch: [[listed()], [listed({ number: 99 })]] },
      "pr vanished": { prs: [openPr(), openPr(), () => new Response("{}", { status: 404 })] },
    };
    for (const [name, change] of Object.entries(cases)) {
      const stub = github(change);
      assert.equal(await readWith(stub), undefined, name);
      assert.equal(urls(stub).filter((url) => url === commitUrl).length, 2, name);
    }
  });

  test("requests only the fixed lowercase commit URL on this repository", async () => {
    const stub = github();
    await readWith(stub);
    const commitCalls = urls(stub).filter((url) => url.includes("/commits/"));
    assert.deepEqual(commitCalls, [commitUrl, commitUrl]);
    for (const url of urls(stub)) {
      assert.ok(url.startsWith(`${api}/`), url);
      assert.ok(!/[?&]page=/.test(url), url);
    }
  });

  test("keeps concurrent reads for sibling environments isolated", async () => {
    const siblingSha = "d".repeat(40);
    const siblingRef = "feature/sibling";
    const siblingDesired = desiredFor({ pr_number: 42, head_ref: siblingRef, head_sha: siblingSha });
    const siblingPr = (change = {}) =>
      openPr({ number: 42, head: { ref: siblingRef, sha: siblingSha, repo: repo() }, ...change });
    const listedSibling = () => {
      const { merged: _merged, ...pr } = siblingPr();
      return pr;
    };
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const seen = [];
    const request = async (url) => {
      seen.push(url);
      await gate;
      if (url === prUrl) return json(openPr());
      if (url === branchUrl) return json([listed()]);
      if (url === commitUrl) return json([listed(), sibling(43)]);
      if (url === `${api}/pulls/42`) return json(siblingPr());
      if (url === `${api}/pulls?state=open&head=Deskohub%3Afeature%2Fsibling&per_page=1`) return json([listedSibling()]);
      if (url === `${api}/commits/${siblingSha}/pulls?per_page=100`) return json([listedSibling()]);
      return new Response("{}", { status: 404 });
    };
    const results = Promise.all([
      readPreviewStatusOwner({ desired, githubToken, request }),
      readPreviewStatusOwner({ desired: siblingDesired, githubToken, request }),
    ]);
    release();
    assert.deepEqual(await results, ["shared", "unique"]);
    assert.equal(seen.length, 2 * fullSequence.length);
  });

  test("returns only the owner and never throws or leaks a provider value", async () => {
    const secret = "provider-secret-value";
    const loud = { ...console };
    const logged = [];
    for (const name of ["log", "info", "warn", "error", "debug"]) {
      console[name] = (...args) => logged.push(args);
    }
    try {
      const leaky = sibling(42, { title: secret, body: secret, user: { login: secret, type: "User" } });
      const results = [
        await readWith(github({ commits: [[listed({ title: secret }), leaky]] })),
        await readWith(github({ commits: [() => { throw new Error(secret); }] })),
        await readWith(github({ commits: [() => new Response(secret, { status: 500 })] })),
        await readWith(github({ commits: [() => json(`[${JSON.stringify(listed())}, "${secret}"]`)] })),
      ];
      assert.deepEqual(results, ["shared", undefined, undefined, undefined]);
      assert.ok(!JSON.stringify(results).includes(secret));
      assert.ok(!JSON.stringify(results).includes(githubToken));
      assert.deepEqual(logged, []);
    } finally {
      Object.assign(console, loud);
    }
  });
});

test("every observation of the proposed status owner still requires a ready human-authored PR", async () => {
  for (const change of [
    { draft:true }, { draft:undefined }, { user:{login:"",type:"User"} },
    { user:{login:"another[bot]",type:"User"} }, { user:{login:"synthetic",type:"Bot"} },
  ]) {
    for (const index of [0,1,2,3]) {
      const prs = Array.from({length:4}, (_, position) => openPr(position === index ? change : {}));
      assert.equal(await readWith(github({ prs })), undefined);
    }
    assert.equal(await readWith(github({branch:[[listed()],[listed(change)]]})), undefined);
    assert.equal(await readWith(github({commits:[[listed(change)]]})), undefined);
  }
});
