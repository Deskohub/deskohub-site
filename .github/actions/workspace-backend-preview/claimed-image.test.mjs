import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { desiredPreviewEnvironment } from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { maxArchiveBytes, pushClaimedImage } from "./claimed-image.mjs";
import { repositoryId } from "./target.mjs";

const shared = "europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/workspace-preview-environments/backend";
const head = "b".repeat(40);
const token = "ya29.synthetic-access-token_0123456789";
const archiveBytes = Buffer.from("synthetic docker archive, never a real image");
const archiveDigest = createHash("sha256").update(archiveBytes).digest("hex");
const desired = (pr, sha = head) => desiredPreviewEnvironment({
  repository_id: repositoryId, pr_number: pr, head_sha: sha, head_ref: `feat/private-ref-${pr}`,
});
// The PR's own repository, spelled out rather than taken from the code under
// test.
const repositoryOf = (scope) =>
  `europe-west1-docker.pkg.dev/deskohub-workspace-sandbox/${scope.environment_id}-images/backend`;
const repository = repositoryOf(desired(17));

let root;
let archive;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "claimed-image-test-"));
  archive = join(root, "image.tar");
  await writeFile(archive, archiveBytes);
});
after(() => rm(root, { recursive: true, force: true }));

/**
 * A local fake crane: it logs each call to a file baked into the script and
 * answers `push` with `reply(destination, pushedSha)`. It never touches a
 * network or a real credential.
 */
let fakes = 0;
const fakeCrane = async ({ reply = "ok", failLogin = false, failPush = false } = {}) => {
  const dir = join(root, `crane-${++fakes}`);
  await mkdir(dir, { mode: 0o700 });
  const log = join(dir, "log.jsonl");
  const crane = join(dir, "crane");
  await writeFile(crane, `#!${process.execPath}
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const entry = { args, stdin, env: { ...process.env }, cwd: process.cwd() };
process.stderr.write("provider error mentioning " + stdin);
if (args[0] === "auth") {
  fs.writeFileSync(path.join(process.env.DOCKER_CONFIG, "config.json"), JSON.stringify({ auths: { [args[2]]: { auth: stdin } } }));
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + "\\n");
  process.exit(${failLogin ? 1 : 0});
}
const config = JSON.parse(fs.readFileSync(path.join(process.env.DOCKER_CONFIG, "config.json"), "utf8"));
entry.authenticated = Object.keys(config.auths);
entry.pushedSha = crypto.createHash("sha256").update(fs.readFileSync(args[1])).digest("hex");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + "\\n");
if (${failPush}) process.exit(1);
const sha = crypto.createHash("sha256").update(args[2] + entry.pushedSha).digest("hex");
const repo = args[2].slice(0, args[2].lastIndexOf(":"));
const replies = {
  ok: repo + "@sha256:" + sha + "\\n",
  bare: repo + "@sha256:" + sha,
  sibling: repo + "-other@sha256:" + sha + "\\n",
  otherProject: repo.replace("deskohub-workspace-sandbox", "deskohub-workspace-production") + "@sha256:" + sha + "\\n",
  otherHost: repo.replace("europe-west1", "us-central1") + "@sha256:" + sha + "\\n",
  shared: ${JSON.stringify(shared)} + "@sha256:" + sha + "\\n",
  otherPr: repo.replace(/-([0-9]+)-images\\//, (_, pr) => "-" + (Number(pr) + 1) + "-images/") + "@sha256:" + sha + "\\n",
  parent: repo.slice(0, repo.lastIndexOf("/")) + "@sha256:" + sha + "\\n",
  tag: args[2] + "\\n",
  upper: repo + "@sha256:" + sha.toUpperCase() + "\\n",
  short: repo + "@sha256:" + sha.slice(1) + "\\n",
  extraLine: "pushed\\n" + repo + "@sha256:" + sha + "\\n",
  twoNewlines: repo + "@sha256:" + sha + "\\n\\n",
  huge: repo + "@sha256:" + sha + "x".repeat(10000),
};
process.stdout.write(replies[${JSON.stringify(reply)}]);
`, { mode: 0o700 });
  const calls = () => existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    : [];
  return { crane, calls };
};

const expectedDigest = (destination) =>
  `sha256:${createHash("sha256").update(destination + archiveDigest).digest("hex")}`;

const push = (crane, overrides = {}) =>
  pushClaimedImage({ desired: desired(17), archive, archiveDigest, accessToken: token, crane, ...overrides });

test("pushes the verified archive copy to the PR's canonical tag and returns the reported digest", async () => {
  const { crane, calls } = await fakeCrane();
  process.env.CLAIMED_IMAGE_AMBIENT_SECRET = "ambient";
  let digest;
  try {
    digest = await push(crane);
  } finally {
    delete process.env.CLAIMED_IMAGE_AMBIENT_SECRET;
  }
  const scope = desired(17);
  const destination = `${repository}:${scope.version.image_tag}`;
  assert.equal(scope.resources.image_repository, repository);
  assert.equal(digest, expectedDigest(destination));
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);

  const [login, pushed, ...rest] = calls();
  assert.equal(rest.length, 0, "no retry");
  assert.deepEqual(login.args, ["auth", "login", "europe-west1-docker.pkg.dev", "--username", "oauth2accesstoken", "--password-stdin"]);
  assert.equal(login.stdin, token);
  assert.equal(pushed.stdin, "");
  assert.equal(pushed.args[0], "push");
  assert.equal(pushed.args[2], destination);
  assert.notEqual(pushed.args[1], archive, "crane pushes the private verified copy");
  assert.equal(pushed.pushedSha, archiveDigest);
  assert.deepEqual(pushed.authenticated, ["europe-west1-docker.pkg.dev"]);
  for (const call of [login, pushed]) {
    assert.deepEqual(Object.keys(call.env).sort(), ["DOCKER_CONFIG", "HOME", "TMPDIR"]);
    assert.ok(!JSON.stringify(call.args).includes(token));
    assert.ok(!JSON.stringify(call.env).includes(token));
  }
  assert.ok(pushed.args[1].startsWith(`${login.env.TMPDIR}/`));
  assert.ok(login.env.DOCKER_CONFIG.startsWith(`${login.env.TMPDIR}/`));
  assert.equal(existsSync(login.env.TMPDIR), false, "credentials and the copy are removed");

  const bare = await fakeCrane({ reply: "bare" });
  assert.equal(await push(bare.crane), digest);
});

test("isolates PRs: each pushes only to its own repository and a substituted scope is refused", async () => {
  const seventeen = await fakeCrane();
  const eighteen = await fakeCrane();
  const first = await push(seventeen.crane);
  const second = await push(eighteen.crane, { desired: desired(18) });
  assert.ok(first && second);
  assert.notEqual(first, second);
  const tag17 = seventeen.calls()[1].args[2];
  const tag18 = eighteen.calls()[1].args[2];
  assert.equal(tag17, `${repositoryOf(desired(17))}:${desired(17).version.image_tag}`);
  assert.equal(tag18, `${repositoryOf(desired(18))}:${desired(18).version.image_tag}`);
  assert.notEqual(repositoryOf(desired(17)), repositoryOf(desired(18)));

  const substitutions = [
    (scope) => { scope.version.image_tag = desired(18).version.image_tag; },
    (scope) => { scope.resources.pr_number = 18; },
    (scope) => { scope.resources.image_repository = `${repository}-other`; },
    (scope) => { scope.resources.image_repository = shared; },
    (scope) => { scope.resources.image_repository = repositoryOf(desired(18)); },
    (scope) => { scope.resources.image_repository = repository.replace("deskohub-workspace-sandbox", "deskohub-workspace-production"); },
    (scope) => { scope.resources.image_repository = repository.replace("europe-west1", "us-central1"); },
    (scope) => { scope.environment_id = desired(18).environment_id; },
    (scope) => { scope.environment_id = "wp-zzzzzz-17"; },
    (scope) => { scope.version.image_tag = `${scope.version.image_tag}/../x`; },
    (scope) => { scope.resources.labels = desired(18).resources.labels; },
    (scope) => { scope.extra = "--insecure"; },
  ];
  for (const substitute of substitutions) {
    const scope = desired(17);
    substitute(scope);
    const { crane, calls } = await fakeCrane();
    assert.equal(await push(crane, { desired: scope }), undefined);
    assert.equal(calls().length, 0);
  }
  for (const invalid of [undefined, null, {}, "pr-17"]) {
    const { crane, calls } = await fakeCrane();
    assert.equal(await push(crane, { desired: invalid }), undefined);
    assert.equal(calls().length, 0);
  }
  assert.equal(await pushClaimedImage(), undefined);
});

test("pushes two PRs at the same head to separate repositories and updates only the one that moved", async () => {
  const [a, b] = [await fakeCrane(), await fakeCrane()];
  const [first, second] = await Promise.all([
    push(a.crane),
    push(b.crane, { desired: desired(18) }),
  ]);
  assert.ok(first && second);
  assert.equal(desired(17).version.head_sha, desired(18).version.head_sha);
  const dest17 = a.calls()[1].args[2];
  const dest18 = b.calls()[1].args[2];
  assert.equal(dest17, `${repositoryOf(desired(17))}:${desired(17).version.image_tag}`);
  assert.equal(dest18, `${repositoryOf(desired(18))}:${desired(18).version.image_tag}`);
  for (const destination of [dest17, dest18]) assert.ok(!destination.startsWith(`${shared}:`));

  // PR 17 moves to a new head: same repository, a new immutable tag; PR 18's
  // destination is untouched.
  const moved = desired(17, "c".repeat(40));
  const c = await fakeCrane();
  const third = await push(c.crane, { desired: moved });
  const dest17next = c.calls()[1].args[2];
  assert.equal(dest17next, `${repositoryOf(desired(17))}:${moved.version.image_tag}`);
  assert.notEqual(dest17next, dest17);
  assert.equal(third, expectedDigest(dest17next));
  assert.equal(b.calls().length, 2, "PR 18 is not pushed again");
});

test("refuses a tampered, substituted or oversized archive before any crane call", async () => {
  const fifo = join(root, "pipe");
  execFileSync("mkfifo", [fifo]);
  const tampered = join(root, "tampered.tar");
  await writeFile(tampered, Buffer.concat([archiveBytes, Buffer.from("!")]));
  const linked = join(root, "linked.tar");
  await symlink(archive, linked);
  const linkedDir = join(root, "linked-dir");
  await symlink(root, linkedDir);
  const empty = join(root, "empty.tar");
  await writeFile(empty, "");
  const oversized = join(root, "oversized.tar");
  await writeFile(oversized, "");
  await truncate(oversized, maxArchiveBytes + 1);

  const cases = [
    { archive: tampered },
    { archive: fifo },
    { archive: linked },
    { archive: join(linkedDir, "image.tar") },
    { archive: root },
    { archive: empty, archiveDigest: createHash("sha256").update("").digest("hex") },
    { archive: oversized },
    { archive: join(root, "missing.tar") },
    { archive: "image.tar" },
    { archive: `${root}/../${root.split("/").pop()}/image.tar` },
    { archiveDigest: `sha256:${archiveDigest}` },
    { archiveDigest: archiveDigest.toUpperCase() },
    { archiveDigest: archiveDigest.slice(1) },
    { archiveDigest: "0".repeat(64) },
    { archiveDigest: undefined },
  ];
  for (const overrides of cases) {
    const { crane, calls } = await fakeCrane();
    assert.equal(await push(crane, overrides), undefined, JSON.stringify(overrides));
    assert.equal(calls().length, 0, JSON.stringify(overrides));
  }
});

test("refuses an untrusted crane path or a malformed token without running anything", async () => {
  const { crane, calls } = await fakeCrane();
  const link = join(root, "crane-link");
  await symlink(crane, link);
  const groupWritable = await fakeCrane();
  await chmod(groupWritable.crane, 0o720);
  const notExecutable = await fakeCrane();
  await chmod(notExecutable.crane, 0o600);
  const openDir = await fakeCrane();
  await chmod(join(openDir.crane, ".."), 0o777);

  for (const untrusted of [undefined, "crane", "./crane", link, groupWritable.crane, notExecutable.crane, openDir.crane, root, join(root, "missing")]) {
    assert.equal(await push(untrusted), undefined, String(untrusted));
  }
  for (const accessToken of [undefined, "", "token with space", "token\n--insecure", "x".repeat(4097)]) {
    assert.equal(await push(crane, { accessToken }), undefined);
  }
  for (const fake of [groupWritable, notExecutable, openDir]) assert.equal(fake.calls().length, 0);
  assert.equal(calls().length, 0);
});

test("refuses a reported reference outside the exact repository or not an exact digest", async () => {
  for (const reply of ["sibling", "otherProject", "otherHost", "shared", "otherPr", "parent", "tag", "upper", "short", "extraLine", "twoNewlines", "huge"]) {
    const { crane, calls } = await fakeCrane({ reply });
    assert.equal(await push(crane), undefined, reply);
    const [login] = calls();
    assert.equal(calls().length, 2, `${reply}: no retry`);
    assert.equal(existsSync(login.env.TMPDIR), false, `${reply}: cleaned up`);
  }
});

test("stops after a failed login or push, never retries and always cleans up", async () => {
  const login = await fakeCrane({ failLogin: true });
  assert.equal(await push(login.crane), undefined);
  assert.equal(login.calls().length, 1);
  assert.equal(existsSync(login.calls()[0].env.TMPDIR), false);

  const pushed = await fakeCrane({ failPush: true });
  assert.equal(await push(pushed.crane), undefined);
  assert.equal(pushed.calls().length, 2);
  assert.equal(existsSync(pushed.calls()[0].env.TMPDIR), false);
});
