import { copyFile, mkdtemp, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { digestOf, image, labelsFor } from "./registry.test-utils.mjs";

// Exercise the actual controller, storage reads and transfer process without
// a network. Substitute only the downloader and the Crane executable.
export async function uploadFixture(t, desired, mode = "success") {
  const root = await mkdtemp(join(tmpdir(), "upload-fixture-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const module = join(root, "upload-publication.mjs");
  await copyFile(new URL("./upload-publication.mjs", import.meta.url), module);
  for (const file of ["build-publication.mjs", "claimed-image.mjs", "inventory-evidence.mjs"]) {
    await symlink(new URL("./" + file, import.meta.url), join(root, file));
  }
  const bytes = "synthetic image " + desired.environment_id;
  const upload = { artifact_id: "73", artifact_digest: "e".repeat(64), image_tar_digest: digestOf(bytes).slice(7) };
  const staged = join(root, "artifact-stage.mjs");
  await writeFile(staged, `
    import { writeFile } from "node:fs/promises";
    import { join } from "node:path";
    export const calls = [];
    export async function stageClaimedArtifact(input) {
      calls.push(input);
      const archive = join(input.directory, "image.tar");
      await writeFile(archive, ${JSON.stringify(bytes)});
      if (${mode === "partial"}) throw Error("private provider response");
      return { archive, archiveDigest: input.upload.image_tar_digest };
    }
  `);
  const crane = join(root, "crane");
  const pushed = join(root, "pushed");
  const digest = digestOf(image({ labels: labelsFor(desired) }).manifest);
  await writeFile(crane, `#!${process.execPath}
    const fs = require("node:fs");
    const [command, file, tag] = process.argv.slice(2);
    if (command === "auth") process.exit(fs.readFileSync(0, "utf8").trim() === "sandbox-stub" ? 0 : 1);
    if (command !== "push" || fs.readFileSync(file, "utf8") !== ${JSON.stringify(bytes)}) process.exit(1);
    fs.writeFileSync(${JSON.stringify(pushed)}, tag, {flag:"wx"});
    if (${mode === "lost"}) process.exit(1);
    console.log(tag.split(":")[0] + "@" + ${JSON.stringify(digest)});
  `, { mode: 0o700 });
  const { calls } = await import(pathToFileURL(staged));
  const { publishUploadedImage } = await import(pathToFileURL(module));
  return { calls, crane, digest, publishUploadedImage, pushed, upload };
}
