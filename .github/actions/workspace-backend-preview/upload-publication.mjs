// Protected main only. The isolated build supplies only the upload identifiers.
// The controller supplies the checked Crane installation and all authority.
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refuse } from "./inventory-evidence.mjs";
import { stageClaimedArtifact } from "./artifact-stage.mjs";
import { publishChangedBuild, publishPreviewBuild } from "./build-publication.mjs";
import { pushClaimedImage, trustedCrane } from "./claimed-image.mjs";

async function publish(options, transfer) {
  const { crane, credentials, upload } = options;
  const snapshot = structuredClone(upload);
  const githubToken = credentials?.GH_TOKEN;
  let directory;
  let result;
  try {
    result = await transfer({
      ...options,
      stageArtifact: async ({ claim, generation }) => {
        // Reject an unavailable tool before downloading or reserving. The
        // transfer repeats the file checks immediately before using it.
        if (!(await trustedCrane(crane))) return undefined;
        directory = await mkdtemp(join(await realpath(tmpdir()), "preview-upload-"));
        return stageClaimedArtifact({ claim, generation, upload: snapshot, githubToken, directory });
      },
      pushImage: (input) => pushClaimedImage({ ...input, crane }),
    });
  } finally {
    if (directory) {
      try {
        await rm(directory, { recursive: true, force: true, maxRetries: 2 });
      } catch {
        // Publication may have completed. Never turn cleanup into a retry.
        result = { state: "cleanup-failed", publication: result };
      }
    }
  }
  return result;
}

export const publishUploadedImage = (options) =>
  publish(options, publishPreviewBuild).catch(() => refuse("publication-unconfirmed"));

export const publishChangedUpload = (options) =>
  publish(options, publishChangedBuild).catch(() => refuse("publication-unconfirmed"));
