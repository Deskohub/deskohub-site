// The isolated job receives only the canonical artifact name. Each
// protected operation reconstructs its own authority and outgoing proof.
import { changedBuildSource, changedCheckpoint, claimChangedBuild, verifyChangedImage } from "./changed-build.mjs";
import { refuse } from "./inventory-evidence.mjs";
import { publishChangedUpload } from "./upload-publication.mjs";

async function run(operation) {
  try {
    return await operation();
  } catch {
    return refuse("change-build-unverified");
  }
}

export function createChangedBuildController(options) {
  try {
    const source = changedBuildSource(options);
    if (!source) return;
    const { crane } = options;
    const { context, journal, progress, authorizeChangeBuild } = source;
    return Object.freeze({
      claim: () => run(() => claimChangedBuild(source)),
      beforeBuild: (receipt) => run(() => changedCheckpoint(source, "build", structuredClone(receipt))),
      publish: (receipt, upload) => run(() => publishChangedUpload({
        ...context, changeAccessToken: journal.accessToken, progressAccessToken: progress.accessToken,
        authorizeChangeBuild, receipt, upload, crane,
      })),
      verifyPublication: () => run(() => verifyChangedImage(source)),
    });
  } catch {
    return undefined;
  }
}
