import { appendFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { $ } from "bun";
import { releaseFeatureFlagSnapshotMarker } from "./release-feature-flag-snapshot";
import { runCommand } from "./shared/command";
import { skippedSourceMapUploadMarker } from "./source-map-upload-failure";

export const findDeploymentUrl = (output: string) =>
  output.match(/https:\/\/[^\s]+\.vercel\.app/g)?.at(-1);

/**
 * GitHub warning annotations for a build that shipped without uploading its
 * source maps, so the release run shows it.
 */
export const skippedSourceMapUploadWarnings = (output: string) =>
  output.split("\n").flatMap((line) => {
    const markerAt = line.indexOf(skippedSourceMapUploadMarker);
    if (markerAt === -1) return [];
    const reason = line
      .slice(markerAt + skippedSourceMapUploadMarker.length)
      .trim()
      .replaceAll("%", "%25")
      .replaceAll("\r", "%0D");
    return [`::warning title=Source maps not uploaded to PostHog::${reason}\n`];
  });

/**
 * The feature flag snapshot the build logged for the backend release, still
 * encoded; none when the build could not refresh it.
 */
export const findReleaseFeatureFlagSnapshot = (output: string) => {
  const line = output
    .split("\n")
    .findLast((line) => line.includes(releaseFeatureFlagSnapshotMarker));
  return line
    ?.slice(
      line.indexOf(releaseFeatureFlagSnapshotMarker) +
        releaseFeatureFlagSnapshotMarker.length
    )
    .trim();
};

/**
 * Reads the snapshot from the deployment's stored build log, because the live
 * stream of `vercel deploy` can lose lines. Any failure leaves the snapshot
 * out, which the backend release warns about; it never stops the release.
 */
export const readReleaseFeatureFlagSnapshot = async ({
  deploymentUrl,
  run = runCommand,
  timeoutMs = 60_000,
  vercelToken,
}: {
  readonly deploymentUrl: string;
  readonly run?: typeof runCommand;
  readonly timeoutMs?: number;
  readonly vercelToken: string;
}) => {
  const log = await run(
    [
      "bunx",
      "vercel@54.9.1",
      "inspect",
      deploymentUrl,
      "--logs",
      "--scope",
      "filip-kalny-projects",
      "--token",
      vercelToken,
    ],
    { timeoutMs }
  ).catch(() => undefined);
  if (log === undefined || log.timedOut || log.exitCode !== 0) {
    process.stderr.write("Could not read the stored Vercel build log.\n");
    return undefined;
  }
  return findReleaseFeatureFlagSnapshot(`${log.stdout}\n${log.stderr}`);
};

const buildStagedProductionDeployment = async () => {
  const githubOutput = process.env.GITHUB_OUTPUT;
  if (!githubOutput) {
    throw new Error("GITHUB_OUTPUT is not set");
  }

  const vercelToken = process.env.VERCEL_TOKEN;
  if (!vercelToken) {
    throw new Error("VERCEL_TOKEN is not set");
  }

  const deployment =
    await $`bunx vercel@54.9.1 deploy --prod --skip-domain --yes --archive=tgz --cwd . --token ${vercelToken}`
      .cwd(fileURLToPath(new URL("../../..", import.meta.url)))
      .quiet()
      .nothrow();
  const deploymentOutput = deployment.stdout.toString();
  process.stdout.write(deploymentOutput);
  process.stderr.write(deployment.stderr);
  for (const warning of skippedSourceMapUploadWarnings(
    `${deploymentOutput}\n${deployment.stderr.toString()}`
  )) {
    process.stdout.write(warning);
  }

  if (deployment.exitCode !== 0) {
    throw new Error(
      `Vercel deployment failed with exit code ${deployment.exitCode}`
    );
  }

  const deploymentUrl = findDeploymentUrl(deploymentOutput);
  if (!deploymentUrl) {
    throw new Error("Vercel did not return a deployment URL");
  }

  const featureFlagSnapshot =
    (await readReleaseFeatureFlagSnapshot({ deploymentUrl, vercelToken })) ??
    "";
  await appendFile(
    githubOutput,
    `url=${deploymentUrl}\nfeature-flag-snapshot=${featureFlagSnapshot}\n`
  );
};

if (import.meta.main) {
  buildStagedProductionDeployment().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  });
}
