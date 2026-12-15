import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import {
  desiredPreviewEnvironment,
  previewEnvironmentId,
} from "../../../packages/workspace-cloud-run/src/preview-environment.mjs";
import { createArtifactStager, stageClaimedArtifact } from "./artifact-stage.mjs";
import { isolatedBuildInputs } from "./build-inputs.mjs";
import { repositoryId } from "./target.mjs";

const actionDirectory = dirname(fileURLToPath(import.meta.url));
const head = "b".repeat(40);
const workflowSha = "a".repeat(40);
const pr = "45";
const generation = "1734220800123456";
const token = "ghs_synthetic-github-token_0123456789";
const image = Buffer.from("synthetic candidate image archive, never a real image");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const imageDigest = sha256(image);
const location = "https://example.blob.core.windows.net/synthetic-signed";
const artifactApi = "https://api.github.com/repos/Deskohub/deskohub-site/actions/artifacts";

const claim = () => ({
  repository_id: String(repositoryId),
  environment_id: previewEnvironmentId({ repositoryId, prNumber: pr }),
  pr_number: pr,
  workflow_id: "7001",
  run_id: "89",
  run_attempt: "1",
  workflow_sha: workflowSha,
  head_sha: head,
});
// The name the isolated runner uploads under, from the controller's builder.
const uploadedName = (forGeneration = generation) =>
  isolatedBuildInputs(
    desiredPreviewEnvironment({ repository_id: repositoryId, pr_number: Number(pr), head_sha: head, head_ref: "feat/private" }),
    forGeneration,
  ).artifact_name;

let root;
let zip;
let zipDigest;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "artifact-stage-test-"));
  zip = join(root, "artifact.zip");
  await writeFile(join(root, "image.tar"), image);
  execFileSync("/usr/bin/python3", [
    "-I", "-c",
    "import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as z: z.write(sys.argv[2], 'image.tar')",
    zip, join(root, "image.tar"),
  ]);
  zipDigest = sha256(readFileSync(zip));
});
after(() => rm(root, { recursive: true, force: true }));

const upload = () => ({ artifact_id: "501", artifact_digest: zipDigest, image_tar_digest: imageDigest });
const metadata = (changes = {}) => ({
  id: 501,
  name: uploadedName(),
  expired: false,
  size_in_bytes: readFileSync(zip).length,
  digest: `sha256:${zipDigest}`,
  workflow_run: {
    id: 89, repository_id: repositoryId, head_repository_id: repositoryId, head_branch: "main", head_sha: workflowSha,
  },
  ...changes,
});

/**
 * A CLI entry that runs the real `stage_claimed` from `artifact.py` with a
 * local fake GitHub opener. It logs each request, its argv and environment,
 * and never opens a socket. `after` tampers with the staged output.
 */
let entries = 0;
const fakeEntry = async ({ meta = metadata(), redirect = true, after: tamper = "" } = {}) => {
  const dir = join(root, `entry-${++entries}`);
  await mkdir(dir, { mode: 0o700 });
  const log = join(dir, "log.jsonl");
  const script = join(dir, "entry.py");
  await writeFile(script, `import io, json, os, sys
sys.path.insert(0, ${JSON.stringify(actionDirectory)})
import artifact
from urllib.error import HTTPError

LOG = ${JSON.stringify(log)}
META = json.loads(${JSON.stringify(JSON.stringify(meta))})
ZIP = ${JSON.stringify(zip)}
LOCATION = ${JSON.stringify(location)}
BASE = artifact.ARTIFACT_API + "/501"

def record(**entry):
    with open(LOG, "a") as out:
        out.write(json.dumps(entry) + "\\n")

record(argv=sys.argv[1:], env=dict(os.environ), cwd=os.getcwd())

class Opener:
    def open(self, request, timeout):
        record(url=request.full_url, authorization=request.get_header("Authorization"))
        if request.full_url == LOCATION:
            response = io.BytesIO(open(ZIP, "rb").read())
            response.status = 200
            return response
        if request.full_url == BASE:
            return io.BytesIO(json.dumps(META).encode())
        assert request.full_url == BASE + "/zip"
        if ${redirect ? "True" : "False"}:
            raise HTTPError(request.full_url, 302, "Found", {"Location": LOCATION}, None)
        return io.BytesIO(b"{}")

try:
    print("provider output mentioning a signed url " + LOCATION)
    artifact.stage_claimed(sys.argv[1:], sys.stdin.buffer, Opener())
${tamper}
except BaseException as error:
    artifact.report(error)
`, { mode: 0o600 });
  const calls = () => existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    : [];
  return { stage: createArtifactStager({ script }), calls };
};

const privateDirectory = () => mkdtemp(join(root, "stage-"));
const input = async (changes = {}) => ({
  claim: claim(), generation, upload: upload(), githubToken: token, directory: await privateDirectory(), ...changes,
});

test("stages the artifact the controller's builder named for this claim and generation", async () => {
  const { stage, calls } = await fakeEntry();
  const options = await input();
  const result = await stage(options);
  const archive = join(options.directory, "image.tar");
  assert.deepEqual(result, { archive, archiveDigest: imageDigest });
  assert.deepEqual(readFileSync(archive), image);
  assert.deepEqual(await readdir(options.directory), ["image.tar"]);

  const [start, ...requests] = calls();
  // Only the fixed directory in argv; the token never reaches argv or env.
  assert.deepEqual(start.argv, ["claimed", options.directory]);
  assert.equal(start.cwd, options.directory);
  assert.deepEqual(start.env, {
    LC_ALL: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8", TMPDIR: options.directory,
  });
  // The token goes to the GitHub API only, never to the signed redirect.
  assert.deepEqual(requests, [
    { url: `${artifactApi}/501`, authorization: `Bearer ${token}` },
    { url: `${artifactApi}/501/zip`, authorization: `Bearer ${token}` },
    { url: location, authorization: null },
  ]);
});

test("accepts the upload's prefixed archive digest", async () => {
  const { stage } = await fakeEntry();
  const result = await stage(await input({ upload: { ...upload(), artifact_digest: `sha256:${zipDigest}` } }));
  assert.equal(result?.archiveDigest, imageDigest);
});

test("refuses an artifact named for another generation, head, PR, attempt or the pilot before downloading it", async () => {
  for (const name of [
    uploadedName(String(BigInt(generation) + 1n)),
    uploadedName().replace(head, "c".repeat(40)),
    uploadedName().replace(`-pr-${pr}-`, "-pr-46-"),
    uploadedName().replace(`${head}-1-`, `${head}-2-`),
    `workspace-backend-pr-${pr}-${head}-1`,
  ]) {
    const { stage, calls } = await fakeEntry({ meta: metadata({ name }) });
    const options = await input();
    assert.equal(await stage(options), undefined, name);
    assert.deepEqual(calls().slice(1).map((call) => call.url), [`${artifactApi}/501`], name);
  }
});

test("refuses an artifact from another run or with other bytes", async () => {
  for (const meta of [
    metadata({ id: 502 }),
    metadata({ workflow_run: { ...metadata().workflow_run, id: 90 } }),
    metadata({ workflow_run: { ...metadata().workflow_run, head_sha: "c".repeat(40) } }),
    metadata({ digest: `sha256:${"0".repeat(64)}` }),
  ]) {
    const { stage, calls } = await fakeEntry({ meta });
    assert.equal(await stage(await input()), undefined);
    assert.deepEqual(calls().slice(1).map((call) => call.url), [`${artifactApi}/501`]);
  }
  const { stage, calls } = await fakeEntry();
  const options = await input({ upload: { ...upload(), image_tar_digest: "0".repeat(64) } });
  assert.equal(await stage(options), undefined);
  // The caller removes the partial output with the directory.
  assert.equal(calls().at(-1).url, location);
});

test("refuses a missing download redirect and anything the CLI leaves besides the verified image", async () => {
  const cases = [
    { redirect: false },
    { after: "    open(sys.argv[2] + '/extra', 'w').close()" },
    { after: "    open(sys.argv[2] + '/image.tar', 'ab').write(b'!')" },
    { after: "    os.link(sys.argv[2] + '/image.tar', sys.argv[2] + '/../linked-' + str(os.getpid()))" },
    { after: "    os.unlink(sys.argv[2] + '/image.tar'); os.symlink(ZIP, sys.argv[2] + '/image.tar')" },
    { after: "    sys.exit(3)" },
    { after: "    os.kill(os.getpid(), 9)" },
  ];
  for (const options of cases) {
    const { stage, calls } = await fakeEntry(options);
    assert.equal(await stage(await input()), undefined, JSON.stringify(options));
    assert.equal(calls().length, 1 + (options.redirect === false ? 2 : 3), JSON.stringify(options));
  }
});

test("refuses invalid claims, generations, uploads, tokens and directories without starting Python", async () => {
  const { stage, calls } = await fakeEntry();
  const withClaim = (changes) => ({ claim: { ...claim(), ...changes } });
  const { environment_id: _, ...withoutEnvironment } = claim();
  const invalid = [
    withClaim({ run_attempt: "2" }),
    withClaim({ repository_id: "1" }),
    withClaim({ pr_number: "46" }),
    withClaim({ environment_id: previewEnvironmentId({ repositoryId, prNumber: 46 }) }),
    withClaim({ head_sha: "B".repeat(40) }),
    withClaim({ workflow_sha: "a".repeat(39) }),
    withClaim({ run_id: 89 }),
    withClaim({ extra: "x" }),
    { claim: withoutEnvironment },
    { claim: undefined },
    { generation: "0" },
    { generation: 901 },
    { generation: "1".repeat(21) },
    { upload: { ...upload(), artifact_id: "0" } },
    { upload: { ...upload(), artifact_id: 501 } },
    { upload: { ...upload(), artifact_digest: "sha512:" + zipDigest } },
    { upload: { ...upload(), image_tar_digest: `sha256:${imageDigest}` } },
    { upload: { ...upload(), artifact_name: uploadedName() } },
    { githubToken: "" },
    { githubToken: "token with spaces" },
    { directory: "relative" },
    { directory: join(root, "missing") },
  ];
  for (const changes of invalid) {
    assert.equal(await stage(await input(changes)), undefined, JSON.stringify(changes));
  }

  const nonEmpty = await privateDirectory();
  await writeFile(join(nonEmpty, "image.tar"), image);
  const shared = await privateDirectory();
  await chmod(shared, 0o755);
  const target = await privateDirectory();
  const linked = join(root, "linked-directory");
  await symlink(target, linked);
  for (const directory of [nonEmpty, shared, linked]) {
    assert.equal(await stage(await input({ directory })), undefined, directory);
  }
  assert.equal(await stage(), undefined);
  assert.deepEqual(calls(), []);
});

test("refuses a CLI entry that others can write or that is reached through a link", async () => {
  const { stage, calls } = await fakeEntry();
  const script = join(root, `entry-${entries}`, "entry.py");
  await chmod(script, 0o660);
  assert.equal(await stage(await input()), undefined);
  await chmod(script, 0o606);
  assert.equal(await stage(await input()), undefined);
  await chmod(script, 0o600);
  const link = join(root, `entry-${entries}`, "link.py");
  await symlink(script, link);
  assert.equal(await createArtifactStager({ script: link })(await input()), undefined);
  assert.deepEqual(calls(), []);
  assert.ok(await stage(await input()));
});

test("the production stager refuses a used directory before starting Python", async () => {
  const directory = await privateDirectory();
  await writeFile(join(directory, "keep"), "");
  assert.equal(await stageClaimedArtifact(await input({ directory })), undefined);
  assert.deepEqual(await readdir(directory), ["keep"]);
});
