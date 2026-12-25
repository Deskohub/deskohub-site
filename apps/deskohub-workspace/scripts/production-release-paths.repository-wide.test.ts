import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { Schema } from "effect";
import { commandOutput } from "./shared/command";

// A production release starts only for the paths its workflow lists. What the
// release ships is read here from the builds themselves, so a file one of them
// starts to read can't be left out of that list.

const repositoryRoot = resolve(import.meta.dir, "../../..");
const dockerfile = "apps/deskohub-workspace-api/Dockerfile";

const ReleaseTrigger = Schema.Struct({
  on: Schema.Struct({
    push: Schema.Struct({ paths: Schema.Array(Schema.String) }),
  }),
});
const releasePaths = Schema.decodeUnknownSync(ReleaseTrigger)(
  Bun.YAML.parse(
    readFileSync(
      resolve(
        repositoryRoot,
        ".github/workflows/deploy-workspace-production.yml"
      ),
      "utf8"
    )
  )
).on.push.paths;
const globs = releasePaths.map((path) => new Bun.Glob(path));
const startsRelease = (file: string) => globs.some((glob) => glob.match(file));

const BuildPlan = Schema.fromJsonString(
  Schema.Struct({
    tasks: Schema.Array(
      Schema.Struct({
        taskId: Schema.String,
        command: Schema.String,
        directory: Schema.String,
        inputs: Schema.Record(Schema.String, Schema.Unknown),
      })
    ),
  })
);

/** Turbo's plan for the website and backend builds, without running them. */
const buildTasks = Schema.decodeSync(BuildPlan)(
  await commandOutput(
    [
      resolve(repositoryRoot, "node_modules/.bin/turbo"),
      "run",
      "build",
      "--filter=deskohub-workspace",
      "--filter=deskohub-workspace-api",
      "--dry=json",
    ],
    { cwd: repositoryRoot }
  )
).tasks.filter(({ command }) => command !== "<NONEXISTENT>");

const fromRoot = (directory: string, file: string) =>
  relative(repositoryRoot, resolve(repositoryRoot, directory, file));

/** Files the Dockerfile copies out of the repository by name. */
const copiedByName = (source: string) =>
  source
    .replaceAll(/\\\n/g, " ")
    .split("\n")
    .flatMap((line) => {
      const [instruction, ...rest] = line.trim().split(/\s+/);
      if (instruction !== "COPY" && instruction !== "ADD") return [];
      const stage = rest.find((word) => word.startsWith("--from="));
      const sources = rest
        .filter((word) => !word.startsWith("--"))
        .slice(0, -1);
      if (stage === undefined) {
        return sources.filter((path) => !path.includes("://"));
      }
      return stage === "--from=prune"
        ? sources
            .filter((path) => path.startsWith("/repo/"))
            .map((path) => path.slice("/repo/".length))
        : [];
    })
    .map((path) => path.replace(/\/$/, ""))
    .filter((path) => path !== ".");

const missing = (files: Iterable<string>) =>
  [...new Set(files)].filter((file) => !startsRelease(file)).toSorted();

describe("production release path filter", () => {
  test("covers every file the website, PWA and backend builds declare", () => {
    const taskIds = buildTasks.map(({ taskId }) => taskId);
    // The PWA is part of the website build.
    expect(taskIds).toContain("deskohub-mobile#build:web");
    expect(taskIds).toContain("deskohub-workspace-api#build");
    expect(
      missing(
        buildTasks.flatMap(({ directory, inputs }) =>
          Object.keys(inputs).map((file) => fromRoot(directory, file))
        )
      )
    ).toEqual([]);
  });

  test("covers every file outside its package that a build command names", () => {
    const named = buildTasks.flatMap(({ command, directory }) =>
      command
        .split(/\s+/)
        .filter((word) => word.startsWith("../"))
        .map((word) => fromRoot(directory, word))
    );
    expect(named.length).toBeGreaterThan(0);
    expect(missing(named)).toEqual([]);
  });

  test("covers what the backend image is built from", () => {
    const copied = copiedByName(
      readFileSync(resolve(repositoryRoot, dockerfile), "utf8")
    );
    expect(copied).toContain("tsconfig.json");
    expect(
      // A directory counts as covered when a file in it is.
      missing([
        dockerfile,
        ".dockerignore",
        ...copied.map((path) => (/\.\w+$/.test(path) ? path : `${path}/file`)),
      ])
    ).toEqual([]);
  });

  test("covers the root files both builds install and run with", () => {
    const { patchedDependencies } = Schema.decodeSync(
      Schema.fromJsonString(
        Schema.Struct({
          patchedDependencies: Schema.Record(Schema.String, Schema.String),
        })
      )
    )(readFileSync(resolve(repositoryRoot, "package.json"), "utf8"));
    expect(
      missing([
        ".vercelignore",
        "bun.lock",
        "package.json",
        "tsconfig.json",
        "turbo.json",
        ...Object.values(patchedDependencies),
      ])
    ).toEqual([]);
  });

  test("covers tracked root files that change every install or task", async () => {
    const { globalDependencies } = Schema.decodeSync(
      Schema.fromJsonString(
        Schema.Struct({ globalDependencies: Schema.Array(Schema.String) })
      )
    )(readFileSync(resolve(repositoryRoot, "turbo.json"), "utf8"));
    const tracked = await commandOutput(
      [
        "git",
        "ls-files",
        "--",
        ...["bunfig.toml", ".npmrc", ...globalDependencies].map(
          (path) => `:(top,glob)${path}`
        ),
      ],
      { cwd: repositoryRoot }
    );
    expect(missing(tracked.split("\n").filter(Boolean))).toEqual([]);
  });

  test("lists only paths that exist, so a moved file can't leave it silently", () => {
    for (const path of releasePaths) {
      const target = path.endsWith("/**") ? dirname(path) : path;
      expect({
        path,
        exists: existsSync(resolve(repositoryRoot, target)),
      }).toEqual({ path, exists: true });
    }
  });
});
