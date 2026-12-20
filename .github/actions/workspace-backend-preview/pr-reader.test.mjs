import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  describePreviewRequest,
  PREVIEW_REQUEST_WORKFLOW,
  revalidatePreviewRequest,
} from "../workspace-e2e-flows/preview-request.mjs";
import { createPrReader } from "./pr-reader.mjs";
import { ownerId, repository, repositoryId } from "./target.mjs";

const maxBodyBytes = 1024 * 1024;
const syntheticToken = "synthetic-github-token-for-pr-reader";
const sha = (char) => char.repeat(40);
const repo = { full_name: repository, id: repositoryId, owner: { id: ownerId } };

const makePr = (number, overrides = {}) => ({
  number,
  state: "open",
  draft: false,
  user: { login: "developer" },
  head: { ref: `feat/pr-${number}`, sha: sha("a"), repo },
  base: { ref: "main", repo },
  body: "## E2E flows\n- admin\n",
  labels: [],
  ...overrides,
});

const makeEnv = (prNumber, headSha = sha("a")) => ({
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REPOSITORY: repository,
  GITHUB_REPOSITORY_ID: String(repositoryId),
  GITHUB_REPOSITORY_OWNER_ID: String(ownerId),
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_PROTECTED: "true",
  GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/${PREVIEW_REQUEST_WORKFLOW}@refs/heads/main`,
  GITHUB_WORKFLOW_SHA: sha("f"),
  GITHUB_SHA: sha("f"),
  WORKSPACE_PREVIEW_MODE: "on-demand",
  PR_NUMBER: prNumber,
  HEAD_SHA: headSha,
});

const okBuffer = (value) => ({
  status: 0,
  signal: null,
  stdout: Buffer.from(JSON.stringify(value), "utf8"),
  stderr: null,
});

const recordingSpawn = (replies) => {
  const calls = [];
  let index = 0;
  const spawnSync = (command, args, options) => {
    calls.push({ command, args: structuredClone(args), options: structuredClone(options) });
    const reply = replies[Math.min(index, replies.length - 1)];
    index += 1;
    return typeof reply === "function" ? reply(command, args, options) : reply;
  };
  return { calls, spawnSync };
};

const withoutConsoleOutput = (fn) => {
  const methods = ["log", "warn", "error", "info", "debug"];
  const originals = Object.fromEntries(methods.map((name) => [name, console[name]]));
  const logged = [];
  for (const name of methods) {
    console[name] = (...args) => logged.push([name, args]);
  }
  try {
    return { result: fn(), logged };
  } finally {
    for (const name of methods) {
      console[name] = originals[name];
    }
  }
};

describe("createPrReader configuration", () => {
  test("accepts an explicit token, synchronous spawnSync and optional approved Linux gh path", () => {
    const defaultTransport = recordingSpawn([okBuffer(makePr(1878))]);
    const defaultReader = createPrReader({
      githubToken: syntheticToken,
      spawnSync: defaultTransport.spawnSync,
    });
    assert.equal(typeof defaultReader, "function");
    assert.deepEqual(defaultReader("1878"), makePr(1878));
    assert.equal(defaultTransport.calls[0].command, "/usr/bin/gh");

    for (const gh of ["/usr/bin/gh", "/usr/local/bin/gh"]) {
      const transport = recordingSpawn([okBuffer(makePr(42))]);
      const reader = createPrReader({
        githubToken: syntheticToken,
        spawnSync: transport.spawnSync,
        gh,
      });
      assert.equal(typeof reader, "function");
      assert.deepEqual(reader("42"), makePr(42));
      assert.equal(transport.calls[0].command, gh);
    }
  });

  test("refuses malformed configuration without throwing, invoking accessors or logging", () => {
    const spawnSync = () => {
      throw new Error("spawnSync must not run");
    };
    let accessorInvoked = false;
    const withGetter = {
      spawnSync,
      get githubToken() {
        accessorInvoked = true;
        return syntheticToken;
      },
    };
    let proxyTrapInvoked = false;
    const proxied = new Proxy(
      { githubToken: syntheticToken, spawnSync },
      {
        getOwnPropertyDescriptor(target, property) {
          proxyTrapInvoked = true;
          return Reflect.getOwnPropertyDescriptor(target, property);
        },
        ownKeys(target) {
          proxyTrapInvoked = true;
          return Reflect.ownKeys(target);
        },
      }
    );
    const nonEnumerable = { githubToken: syntheticToken };
    Object.defineProperty(nonEnumerable, "spawnSync", { value: spawnSync, enumerable: false });

    const invalidInputs = [
      undefined,
      null,
      syntheticToken,
      123,
      [],
      proxied,
      withGetter,
      nonEnumerable,
      Object.create({ githubToken: syntheticToken, spawnSync }),
      { githubToken: syntheticToken, spawnSync, extra: true },
      { githubToken: syntheticToken, spawnSync, [Symbol("x")]: true },
      { spawnSync },
      { githubToken: "", spawnSync },
      { githubToken: " synthetic-token ", spawnSync },
      { githubToken: "synthetic-token\n", spawnSync },
      { githubToken: "synthetic$token", spawnSync },
      { githubToken: "a".repeat(4097), spawnSync },
      { githubToken: 123, spawnSync },
      { githubToken: syntheticToken },
      { githubToken: syntheticToken, spawnSync: null },
      { githubToken: syntheticToken, spawnSync: "spawnSync" },
      { githubToken: syntheticToken, spawnSync: async () => okBuffer(makePr(1)) },
      { githubToken: syntheticToken, spawnSync: function* () { yield okBuffer(makePr(1)); } },
      { githubToken: syntheticToken, spawnSync, gh: undefined },
      { githubToken: syntheticToken, spawnSync, gh: null },
      { githubToken: syntheticToken, spawnSync, gh: "" },
      { githubToken: syntheticToken, spawnSync, gh: "gh" },
      { githubToken: syntheticToken, spawnSync, gh: "./gh" },
      { githubToken: syntheticToken, spawnSync, gh: "/tmp/gh" },
      { githubToken: syntheticToken, spawnSync, gh: "/usr/bin/env" },
      { githubToken: syntheticToken, spawnSync, gh: "/usr/bin/../bin/gh" },
      { githubToken: syntheticToken, spawnSync, gh: "/usr/bin/gh\n" },
    ];

    const { logged } = withoutConsoleOutput(() => {
      for (const input of invalidInputs) {
        assert.equal(createPrReader(input), undefined);
      }
    });
    assert.equal(accessorInvoked, false);
    assert.equal(proxyTrapInvoked, false);
    assert.deepEqual(logged, []);
  });

  test("snapshots configuration up front so later input mutations have no effect", () => {
    const original = recordingSpawn([okBuffer(makePr(1878))]);
    const replacement = recordingSpawn([okBuffer(makePr(1878))]);
    const input = {
      githubToken: syntheticToken,
      spawnSync: original.spawnSync,
      gh: "/usr/local/bin/gh",
    };
    const readPr = createPrReader(input);
    input.githubToken = "mutated-token";
    input.spawnSync = replacement.spawnSync;
    input.gh = "/usr/bin/gh";

    assert.deepEqual(readPr("1878"), makePr(1878));
    assert.equal(original.calls.length, 1);
    assert.equal(replacement.calls.length, 0);
    assert.equal(original.calls[0].command, "/usr/local/bin/gh");
    assert.equal(original.calls[0].options.env.GH_TOKEN, syntheticToken);
  });
});

describe("bounded gh api invocation and subprocess isolation", () => {
  test("passes fixed repository, host, headers, minimal env, stdio and resource bounds with no token on argv", () => {
    const ambient = {
      GH_TOKEN: "ambient-gh-token",
      GITHUB_TOKEN: "ambient-github-token",
      GITHUB_API_URL: "https://evil.invalid/api/v3",
      GH_HOST: "evil.invalid",
      GH_ENTERPRISE_TOKEN: "ambient-enterprise-token",
      GH_CONFIG_DIR: "/tmp/ambient-gh-config",
      HOME: "/tmp/ambient-home",
      XDG_CONFIG_HOME: "/tmp/ambient-xdg",
      HTTP_PROXY: "http://proxy.invalid:8080",
      HTTPS_PROXY: "http://proxy.invalid:8443",
      ALL_PROXY: "socks5://proxy.invalid:1080",
      BASH_ENV: "/tmp/ambient-bash-env",
      SHELL: "/bin/sh",
    };
    const saved = Object.fromEntries(
      Object.keys(ambient).map((key) => [key, Object.hasOwn(process.env, key) ? process.env[key] : undefined])
    );
    Object.assign(process.env, ambient);

    try {
      const transport = recordingSpawn([
        (command, args, options) => {
          // Mutate passed arrays/objects to confirm later reads get fresh values.
          args.push("--paginate");
          options.env.GH_TOKEN = "tampered";
          options.timeout = 999_999;
          return okBuffer(makePr(1878));
        },
        okBuffer(makePr(999999999)),
      ]);
      const readPr = createPrReader({
        githubToken: syntheticToken,
        spawnSync: transport.spawnSync,
      });

      assert.deepEqual(readPr("1878"), makePr(1878));
      assert.deepEqual(readPr("999999999"), makePr(999999999));

      assert.equal(transport.calls.length, 2);
      const [first, second] = transport.calls;
      assert.equal(first.command, "/usr/bin/gh");
      assert.deepEqual(first.args, [
        "api",
        "--method",
        "GET",
        "--hostname",
        "github.com",
        "-H",
        "Accept: application/vnd.github+json",
        "-H",
        "X-GitHub-Api-Version: 2022-11-28",
        "--",
        `repos/${repository}/pulls/1878`,
      ]);
      assert.equal(first.args.some((arg) => arg.includes(syntheticToken)), false);
      assert.equal(first.args.some((arg) => /authorization/i.test(arg)), false);
      assert.deepEqual(first.options, {
        cwd: "/",
        encoding: "buffer",
        env: {
          GH_CONFIG_DIR: "/nonexistent",
          GH_HOST: "github.com",
          GH_NO_UPDATE_NOTIFIER: "1",
          GH_PROMPT_DISABLED: "1",
          GH_TOKEN: syntheticToken,
          LC_ALL: "C.UTF-8",
          NO_COLOR: "1",
        },
        killSignal: "SIGKILL",
        maxBuffer: maxBodyBytes,
        shell: false,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 15_000,
        windowsHide: true,
      });

      // Second invocation is unaffected by first call's mutations.
      assert.deepEqual(second.args, [
        "api",
        "--method",
        "GET",
        "--hostname",
        "github.com",
        "-H",
        "Accept: application/vnd.github+json",
        "-H",
        "X-GitHub-Api-Version: 2022-11-28",
        "--",
        `repos/${repository}/pulls/999999999`,
      ]);
      assert.equal(second.options.env.GH_TOKEN, syntheticToken);
      assert.equal(second.options.timeout, 15_000);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("refuses malformed PR numbers without invoking spawnSync", () => {
    const transport = recordingSpawn([okBuffer(makePr(1878))]);
    const readPr = createPrReader({
      githubToken: syntheticToken,
      spawnSync: transport.spawnSync,
    });

    const invalidNumbers = [
      undefined,
      null,
      true,
      false,
      1878,
      1878n,
      {},
      [],
      { toString: () => "1878" },
      Symbol("1878"),
      "",
      "0",
      "01",
      "01878",
      "-1",
      "+1",
      "1.5",
      "1e3",
      " 1878",
      "1878 ",
      "1878\n",
      "1000000000",
      "1878/files",
      "1878?per_page=1",
      "1878#frag",
      "../1878",
      "1878 --hostname evil.invalid",
    ];
    for (const value of invalidNumbers) {
      assert.equal(readPr(value), undefined);
    }
    assert.equal(transport.calls.length, 0);

    // Lower canonical boundary "1" is accepted.
    const boundary = recordingSpawn([okBuffer(makePr(1))]);
    const readBoundary = createPrReader({
      githubToken: syntheticToken,
      spawnSync: boundary.spawnSync,
    });
    assert.deepEqual(readBoundary("1"), makePr(1));
    assert.equal(boundary.calls.length, 1);
  });

  test("accepts Buffer, Uint8Array and string stdout up to exactly 1 MiB", () => {
    const prefix = '{"number":1878,"body":"';
    const suffix = '"}';
    const exactPayload = `${prefix}${"x".repeat(maxBodyBytes - prefix.length - suffix.length)}${suffix}`;
    assert.equal(Buffer.byteLength(exactPayload, "utf8"), maxBodyBytes);

    const bytes = new Uint8Array(Buffer.from(exactPayload, "utf8"));
    const transport = recordingSpawn([
      { status: 0, signal: null, stdout: Buffer.from(exactPayload, "utf8") },
      { status: 0, signal: null, stdout: bytes },
      { status: 0, signal: null, stdout: exactPayload },
    ]);
    const readPr = createPrReader({
      githubToken: syntheticToken,
      spawnSync: transport.spawnSync,
    });

    for (let index = 0; index < 3; index += 1) {
      const pr = readPr("1878");
      assert.equal(pr.number, 1878);
      assert.equal(pr.body.length, maxBodyBytes - prefix.length - suffix.length);
    }
    assert.equal(transport.calls.length, 3);
  });
});

describe("sanitized failure behavior", () => {
  test("treats revoked objects and a non-buffer process result as unavailable", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    assert.equal(createPrReader(proxy), undefined);
    for (const stdout of [proxy, Object.create(Uint8Array.prototype)]) {
      const readPr = createPrReader({
        githubToken: syntheticToken,
        spawnSync: () => ({ status: 0, stdout }),
      });
      assert.equal(readPr("1878"), undefined);
    }
  });

  test("refuses throw, timeout, nonzero, signal, oversized, invalid encoding, nonobject and foreign-number responses without throwing or logging", () => {
    const prefix = '{"number":1878,"body":"';
    const suffix = '"}';
    const oversizedAscii = `${prefix}${"x".repeat(maxBodyBytes - prefix.length - suffix.length + 1)}${suffix}`;
    assert.equal(Buffer.byteLength(oversizedAscii, "utf8"), maxBodyBytes + 1);

    // Multi-byte UTF-8 string whose JS `.length` is under 1 MiB but UTF-8 byte length exceeds 1 MiB.
    const multiByteChar = "é"; // 2 UTF-8 bytes, 1 UTF-16 code unit
    const repeatCount = Math.floor((maxBodyBytes - prefix.length - suffix.length) / 2) + 1;
    const oversizedUtf8String = `${prefix}${multiByteChar.repeat(repeatCount)}${suffix}`;
    assert.ok(oversizedUtf8String.length < maxBodyBytes);
    assert.ok(Buffer.byteLength(oversizedUtf8String, "utf8") > maxBodyBytes);

    let resultGetterInvoked = false;
    const getterResult = {
      status: 0,
      signal: null,
      get stdout() {
        resultGetterInvoked = true;
        return Buffer.from(JSON.stringify(makePr(1878)), "utf8");
      },
    };
    const inheritedResult = Object.create(okBuffer(makePr(1878)));
    const symbolResult = { ...okBuffer(makePr(1878)), [Symbol("secret")]: true };
    const nonEnumerableResult = { status: 0, signal: null };
    Object.defineProperty(nonEnumerableResult, "stdout", {
      value: Buffer.from(JSON.stringify(makePr(1878)), "utf8"),
      enumerable: false,
    });
    let proxyTrapInvoked = false;
    const proxiedResult = new Proxy(okBuffer(makePr(1878)), {
      getOwnPropertyDescriptor(target, property) {
        proxyTrapInvoked = true;
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    const proxiedStdout = new Proxy(Buffer.from(JSON.stringify(makePr(1878)), "utf8"), {});

    const timeoutError = Object.assign(new Error(`ETIMEDOUT ${syntheticToken}`), { code: "ETIMEDOUT" });
    const enobufsError = Object.assign(new Error("ENOBUFS stdout maxBuffer length exceeded"), { code: "ENOBUFS" });

    const failureReplies = [
      () => {
        throw new Error(`spawn failed with ${syntheticToken}`);
      },
      () => {
        throw "raw failure payload";
      },
      undefined,
      null,
      123,
      "ok",
      [],
      Promise.resolve(okBuffer(makePr(1878))),
      getterResult,
      inheritedResult,
      symbolResult,
      nonEnumerableResult,
      proxiedResult,
      { status: null, signal: "SIGKILL", error: timeoutError, stdout: Buffer.alloc(0) },
      { status: 0, signal: null, error: timeoutError, stdout: Buffer.from(JSON.stringify(makePr(1878))) },
      { status: 0, signal: null, error: enobufsError, stdout: Buffer.from(JSON.stringify(makePr(1878))) },
      { status: 0, signal: null, error: "non-null error", stdout: Buffer.from(JSON.stringify(makePr(1878))) },
      { status: 1, signal: null, stdout: Buffer.from(JSON.stringify(makePr(1878))) },
      { status: 127, signal: null, stdout: Buffer.from("") },
      { status: null, signal: null, stdout: Buffer.from(JSON.stringify(makePr(1878))) },
      { status: "0", signal: null, stdout: Buffer.from(JSON.stringify(makePr(1878))) },
      { status: 0, signal: "SIGKILL", stdout: Buffer.from(JSON.stringify(makePr(1878))) },
      { status: 0, signal: "SIGTERM", stdout: Buffer.from(JSON.stringify(makePr(1878))) },
      { status: 0, signal: "", stdout: Buffer.from(JSON.stringify(makePr(1878))) },
      { status: 0, signal: null, stdout: undefined },
      { status: 0, signal: null, stdout: null },
      { status: 0, signal: null, stdout: 42 },
      { status: 0, signal: null, stdout: { number: 1878 } },
      { status: 0, signal: null, stdout: proxiedStdout },
      { status: 0, signal: null, stdout: Buffer.alloc(0) },
      { status: 0, signal: null, stdout: "" },
      { status: 0, signal: null, stdout: Buffer.from(oversizedAscii, "utf8") },
      { status: 0, signal: null, stdout: new Uint8Array(Buffer.from(oversizedAscii, "utf8")) },
      { status: 0, signal: null, stdout: oversizedAscii },
      { status: 0, signal: null, stdout: oversizedUtf8String },
      { status: 0, signal: null, stdout: Buffer.from([0x7b, 0xff, 0x7d]) },
      { status: 0, signal: null, stdout: Buffer.from("{not-json", "utf8") },
      { status: 0, signal: null, stdout: Buffer.from(`HTTP/1.1 200 OK\r\n\r\n${JSON.stringify(makePr(1878))}`, "utf8") },
      { status: 0, signal: null, stdout: Buffer.from("null", "utf8") },
      { status: 0, signal: null, stdout: Buffer.from("true", "utf8") },
      { status: 0, signal: null, stdout: Buffer.from("1878", "utf8") },
      { status: 0, signal: null, stdout: Buffer.from('"1878"', "utf8") },
      { status: 0, signal: null, stdout: Buffer.from("[]", "utf8") },
      { status: 0, signal: null, stdout: Buffer.from(JSON.stringify([makePr(1878)]), "utf8") },
      { status: 0, signal: null, stdout: Buffer.from("{}", "utf8") },
      { status: 0, signal: null, stdout: Buffer.from(JSON.stringify({ number: "1878" }), "utf8") },
      { status: 0, signal: null, stdout: Buffer.from(JSON.stringify(makePr(1879)), "utf8") },
      { status: 0, signal: null, stdout: Buffer.from('{"__proto__":{"number":1878}}', "utf8") },
    ];

    const transport = recordingSpawn(failureReplies);
    const readPr = createPrReader({
      githubToken: syntheticToken,
      spawnSync: transport.spawnSync,
    });

    const { logged } = withoutConsoleOutput(() => {
      for (let index = 0; index < failureReplies.length; index += 1) {
        assert.equal(readPr("1878"), undefined, `failure case #${index}`);
      }
    });
    assert.equal(transport.calls.length, failureReplies.length);
    assert.equal(resultGetterInvoked, false);
    assert.equal(proxyTrapInvoked, false);
    assert.deepEqual(logged, []);
  });
});

describe("fresh PR samples during revalidation", () => {
  test("never caches across repeated calls and passes raw PR to describePreviewRequest", () => {
    const forkRepo = { full_name: "External/deskohub-site", id: 999, owner: { id: 888 } };
    const transport = recordingSpawn([
      okBuffer(makePr(1878, { state: "closed" })),
      okBuffer(makePr(1878, { state: "closed" })),
      okBuffer(makePr(1878, { draft: true })),
      okBuffer(makePr(1878, { head: { ref: "feat/pr-1878", sha: sha("a"), repo: forkRepo } })),
      okBuffer(makePr(1878, { body: "## E2E flows\n- none\n", labels: [{ name: "workspace-preview" }] })),
    ]);
    const readPr = createPrReader({
      githubToken: syntheticToken,
      spawnSync: transport.spawnSync,
    });
    const env = makeEnv("1878");

    const first = readPr("1878");
    assert.equal(describePreviewRequest(first, env).reason, "pr-closed");
    first.state = "mutated";
    const second = readPr("1878");
    assert.notEqual(second, first);
    assert.equal(second.state, "closed");
    assert.equal(describePreviewRequest(readPr("1878"), env).reason, "pr-draft");
    assert.equal(describePreviewRequest(readPr("1878"), env).reason, "pr-not-internal");
    const fifth = describePreviewRequest(readPr("1878"), env);
    assert.equal(fifth.ok, true);
    assert.equal(fifth.request.demand, "preview");
    assert.equal(transport.calls.length, 5);
  });

  test("revalidates live demand across successive calls as demand changes or fails", () => {
    const liveEnv = makeEnv("1878");
    const requested = { pr_number: 1878 };
    const current = makePr(1878);
    const changed = { ...current, head: { ...current.head, sha: sha("b") } };
    const quiet = { ...changed, body: "## E2E flows\n- none\n" };
    const closed = { ...changed, state: "closed" };
    const timedOut = { status:null, signal:"SIGKILL", error:new Error("ETIMEDOUT"), stdout: Buffer.alloc(0) };
    const transport = recordingSpawn([
      ...[current, current, current, changed, quiet, quiet, quiet, closed, closed].map(okBuffer),
      timedOut, timedOut,
    ]);
    const readPr = createPrReader({
      githubToken: syntheticToken,
      spawnSync: transport.spawnSync,
    });
    const revalidate = () =>
      revalidatePreviewRequest(liveEnv, requested, (context) =>
        describePreviewRequest(readPr(context.PR_NUMBER), context)
      );

    const first = revalidate();
    assert.equal(first.ok, true);
    assert.equal(first.request.head_sha, sha("a"));
    assert.equal(transport.calls.length, 2);

    assert.deepEqual(revalidate(), { ok: false, reason: "pr-changing" });
    assert.equal(transport.calls.length, 5);

    assert.deepEqual(revalidate(), { ok: false, reason: "no-demand" });
    assert.equal(transport.calls.length, 7);

    assert.deepEqual(revalidate(), { ok: false, reason: "pr-closed" });
    assert.equal(transport.calls.length, 9);

    assert.deepEqual(revalidate(), { ok: false, reason: "pr-unreadable" });
    assert.equal(transport.calls.length, 11);
  });
});
