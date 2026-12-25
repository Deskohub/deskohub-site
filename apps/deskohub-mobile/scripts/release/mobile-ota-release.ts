// Decides which commit's app may be published, over the air for
// .github/workflows/mobile-ota.yml and as a store build for
// .github/workflows/mobile-release.yml. An app must never reach phones before
// the server it was written against.
//
// Usage (from the repository root):
//   bun apps/deskohub-mobile/scripts/release/mobile-ota-release.ts select \
//     --main <ref> [--event-commit <sha>] [--commit <sha> [--skip-server-check]]
//   bun apps/deskohub-mobile/scripts/release/mobile-ota-release.ts platforms \
//     --main <ref> --commit <sha> --published <file> [--republish]
//
// `select` prints the commit to publish: the newest commit on main that the
// server confirmed live covers. It reads GITHUB_TOKEN, GITHUB_REPOSITORY and
// GITHUB_API_URL. `platforms` compares that commit with what
// `publish-mobile-update.ts --published` found out, and prints the platforms
// that need it. Both print GitHub Actions output lines to stdout. `select`
// exits with 3 when the named commit still waits for a server release, and
// with 1 for any other failure.
//
// "Covers" is about history, not content: the live server also covers a commit
// whose server change a later commit reverted. A run without `--commit` takes
// the newest covered commit, which has the revert too. With `--commit`, the
// person who named it has to know.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { Schema } from "effect";
import {
  isAncestor,
  readChangedFiles,
  readGitFile,
  resolveCommit,
  runGit,
} from "./git-history";
import {
  findLiveServerRelease,
  type LiveServerRelease,
  serverReleaseWorkflowPath,
} from "./live-server-release";
import {
  evaluateRangeAtGitRefs,
  type MobileOtaDecision,
} from "./mobile-ota-trigger";

const ServerReleaseTrigger = Schema.Struct({
  on: Schema.Struct({
    push: Schema.Struct({ paths: Schema.Array(Schema.String) }),
  }),
});

/**
 * Whether an app with a change to a file waits for a server release: every
 * file that starts one, by the release workflow's own path filter at `ref`,
 * except the app's own. Those start one only because the website ships the
 * same app as the PWA. An exclusion is ignored, so a path that may or may not
 * start a release counts as one that does.
 */
const neededServerPathsAt = (ref: string) => {
  const workflow = readGitFile(ref, serverReleaseWorkflowPath);
  if (workflow === null) {
    throw new Error(`${ref} has no ${serverReleaseWorkflowPath}`);
  }
  const globs = Schema.decodeUnknownSync(ServerReleaseTrigger)(
    Bun.YAML.parse(workflow)
  )
    .on.push.paths.filter((path) => !path.startsWith("!"))
    .map((path) => new Bun.Glob(path));
  return (file: string) =>
    !file.startsWith("apps/deskohub-mobile/") &&
    globs.some((glob) => glob.match(file));
};

/**
 * The newest commit on main whose app the live server covers: the live commit
 * itself, plus the commits after it up to the first that needs a server
 * release. Everything from that one on waits for its release.
 */
export const newestCoveredCommit = (live: string, main: string) => {
  const needsServer = neededServerPathsAt(live);
  const later = runGit([
    "rev-list",
    "--first-parent",
    "--reverse",
    `${live}..${main}`,
  ]);
  if (!later.ok) {
    throw new Error(`git rev-list ${live}..${main} failed: ${later.stderr}`);
  }
  let covered = live;
  for (const commit of later.stdout.split("\n").filter(Boolean)) {
    if (readChangedFiles(live, commit).some(needsServer)) break;
    covered = commit;
  }
  return covered;
};

/** The named commit can go out once a later server release covers it. */
class WaitsForServerRelease extends Error {}

interface Selection extends MobileOtaDecision {
  readonly commit?: string;
}

interface SelectOptions {
  readonly main: string;
  /** The commit that started the run. Nothing publishes until it is covered. */
  readonly eventCommit?: string;
  /** The one commit a person asked for. */
  readonly commit?: string;
  readonly skipServerCheck: boolean;
  readonly findLive: () => Promise<LiveServerRelease | undefined>;
}

const short = (commit: string) => commit.slice(0, 12);

/**
 * Publishing runs from the published commit's own checkout, so an older one
 * lacks the scripts the workflow calls.
 */
const canPublish = (commit: string) =>
  readGitFile(
    commit,
    "apps/deskohub-mobile/scripts/release/mobile-ota-release.ts"
  ) !== null;

const publishCommit = (commit: string, reason: string): Selection =>
  canPublish(commit)
    ? { shouldPublish: true, commit, reason }
    : {
        shouldPublish: false,
        reason: `${short(commit)} predates app updates that wait for the server`,
      };

export const selectCommit = async ({
  main,
  eventCommit,
  commit,
  skipServerCheck,
  findLive,
}: SelectOptions): Promise<Selection> => {
  if (skipServerCheck && commit === undefined) {
    throw new Error("Name the commit to publish without the server check");
  }
  if (commit !== undefined) {
    if (!/^[0-9a-f]{40}$/.test(commit)) {
      throw new Error("The commit must be a full 40-character SHA");
    }
    if (!isAncestor(resolveCommit(commit), main)) {
      throw new Error(
        `${short(commit)} is not on main, and only commits on main are published`
      );
    }
    if (!canPublish(commit)) {
      throw new Error(
        `${short(commit)} predates app updates that wait for the server; publish it from its own checkout`
      );
    }
    if (skipServerCheck) {
      return publishCommit(commit, "requested without the server check");
    }
  }

  const live = await findLive();
  if (live === undefined) {
    return stop(commit, "no recent server release is confirmed live");
  }
  if (!isAncestor(live.commit, main)) {
    return stop(commit, `the live server ${short(live.commit)} is not on main`);
  }
  const covered = newestCoveredCommit(live.commit, main);
  const server = `server ${short(live.commit)}, confirmed live by run ${live.runId}`;
  const wanted = commit ?? eventCommit;
  if (wanted !== undefined && !isAncestor(wanted, covered)) {
    return stop(
      commit,
      `${short(wanted)} waits for its server release; the ${server}, covers only ${short(covered)}`
    );
  }
  return publishCommit(commit ?? covered, `covered by the ${server}`);
};

/** A person's request fails visibly; an automatic run just has nothing to do. */
const stop = (requested: string | undefined, reason: string): Selection => {
  if (requested !== undefined) throw new WaitsForServerRelease(reason);
  return { shouldPublish: false, reason };
};

/** What `publish-mobile-update.ts --published` writes for each platform. */
const PublishedApps = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      platform: Schema.Literals(["android", "ios"]),
      published: Schema.Union([
        Schema.Struct({ type: Schema.Literal("none") }),
        Schema.Struct({
          type: Schema.Literal("update"),
          commit: Schema.NullOr(Schema.String),
        }),
        Schema.Struct({
          type: Schema.Literal("rollBackToEmbedded"),
          publishedAt: Schema.String,
        }),
      ]),
    })
  )
);
type PublishedApp = (typeof PublishedApps.Type)[number]["published"];

/**
 * Whether `commit` should replace what a platform serves now. It never
 * replaces a newer app, or an equal one: customers would get a restart prompt
 * for nothing. A published commit that isn't on main can't be compared, and no
 * later run could either, so that fails instead of holding every update back.
 */
export const decideReplacement = (
  { commit, main }: { readonly commit: string; readonly main: string },
  published: PublishedApp
): MobileOtaDecision => {
  switch (published.type) {
    case "none":
      return { shouldPublish: true, reason: "nothing published yet" };
    case "update": {
      const { commit: current } = published;
      // Only updates from before this check record no commit, and every commit
      // that has this check is newer than those.
      if (current === null) {
        return { shouldPublish: true, reason: "published commit not recorded" };
      }
      if (isAncestor(current, commit)) {
        return evaluateRangeAtGitRefs(current, commit);
      }
      if (!isAncestor(current, main)) {
        throw new Error(
          `The published app's commit ${current} is not on main, so no automatic run can replace it. Run "Mobile OTA update" by hand from main with commit=${commit}`
        );
      }
      return {
        shouldPublish: false,
        reason: `the published app ${short(current)} is newer`,
      };
    }
    case "rollBackToEmbedded": {
      // Someone took the app back. It stays back until the app changes again.
      const rolledBackAt = runGit([
        "rev-list",
        "-1",
        "--first-parent",
        `--before=${published.publishedAt}`,
        commit,
      ]).stdout.trim();
      if (rolledBackAt === "") {
        return { shouldPublish: false, reason: "rolled back by hand" };
      }
      const change = evaluateRangeAtGitRefs(rolledBackAt, commit);
      return change.shouldPublish
        ? change
        : {
            shouldPublish: false,
            reason: "rolled back by hand, and the app has not changed since",
          };
    }
  }
};

const print = (outputs: Readonly<Record<string, string | boolean>>) => {
  for (const [name, value] of Object.entries(outputs)) {
    process.stdout.write(
      `${name}=${String(value).replaceAll(/[\r\n]+/g, " ")}\n`
    );
  }
};

const requireEnv = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const main = async () => {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      main: { type: "string", default: "origin/main" },
      "event-commit": { type: "string" },
      commit: { type: "string" },
      "skip-server-check": { type: "boolean", default: false },
      published: { type: "string" },
      republish: { type: "boolean", default: false },
    },
  });
  // The workflow passes an input nobody filled in as an empty string.
  const commit = values.commit || undefined;

  if (command === "select") {
    const { shouldPublish, reason, ...selected } = await selectCommit({
      main: values.main,
      eventCommit: values["event-commit"] || undefined,
      commit,
      skipServerCheck: values["skip-server-check"],
      findLive: () =>
        findLiveServerRelease({
          url: requireEnv("GITHUB_API_URL"),
          repository: requireEnv("GITHUB_REPOSITORY"),
          token: requireEnv("GITHUB_TOKEN"),
        }),
    });
    print({
      "should-publish": shouldPublish,
      commit: selected.commit ?? "",
      reason,
    });
    return;
  }

  if (command === "platforms" && commit && values.published) {
    const decisions = Schema.decodeSync(PublishedApps)(
      readFileSync(values.published, "utf8")
    ).map(({ platform, published }) => ({
      platform,
      ...(values.republish
        ? { shouldPublish: true, reason: "requested by hand" }
        : decideReplacement({ commit, main: values.main }, published)),
    }));
    print({
      platforms: decisions
        .filter(({ shouldPublish }) => shouldPublish)
        .map(({ platform }) => platform)
        .join(" "),
      reason: decisions
        .map(({ platform, reason }) => `${platform}: ${reason}`)
        .join("; "),
    });
    return;
  }

  throw new Error("Usage: mobile-ota-release.ts select|platforms [options]");
};

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `::error title=App not published::${message.replaceAll(/[\r\n]+/g, " ")}\n`
    );
    process.exit(error instanceof WaitsForServerRelease ? 3 : 1);
  }
}
