import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  serverReleaseConfirmJob,
  serverReleaseWorkflow,
} from "./live-server-release";

type Step = {
  readonly env?: Readonly<Record<string, string>>;
  readonly id?: string;
  readonly if?: string;
  readonly name?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly with?: Readonly<Record<string, unknown>>;
  readonly "working-directory"?: string;
};

type Concurrency = {
  readonly group?: string;
  readonly "cancel-in-progress"?: boolean;
};

type Job = {
  readonly concurrency?: Concurrency;
  readonly env?: Readonly<Record<string, string>>;
  readonly environment?: unknown;
  readonly name?: string;
  readonly if?: string;
  readonly needs?: string | readonly string[];
  readonly steps: readonly Step[];
};

type PushTrigger = {
  readonly branches?: readonly string[];
  readonly paths?: readonly string[];
};

type Workflow = {
  readonly concurrency?: Concurrency;
  readonly env?: Readonly<Record<string, string>>;
  readonly jobs: Readonly<Record<string, Job>>;
  readonly on: {
    readonly push?: PushTrigger;
    readonly pull_request?: unknown;
    readonly workflow_dispatch?: {
      readonly inputs?: Readonly<
        Record<string, { readonly default?: unknown; readonly type?: string }>
      >;
    };
    readonly workflow_run?: {
      readonly workflows?: readonly string[];
      readonly types?: readonly string[];
      readonly branches?: readonly string[];
    };
  };
  readonly name?: string;
  readonly permissions?: Readonly<Record<string, string>>;
};

const repositoryRoot = resolve(import.meta.dir, "../../../..");

const readWorkflow = (name: string) =>
  Bun.YAML.parse(
    readFileSync(resolve(repositoryRoot, ".github/workflows", name), "utf8")
  ) as Workflow;

const ota = readWorkflow("mobile-ota.yml");
const release = readWorkflow("mobile-release.yml");
const serverRelease = readWorkflow(serverReleaseWorkflow);
const decideJob = ota.jobs.decide;
const publishJob = ota.jobs.publish;
if (decideJob === undefined || publishJob === undefined) {
  throw new Error("mobile-ota.yml must define decide and publish jobs.");
}

describe("mobile-ota.yml security and isolation", () => {
  test("never runs on pull requests and deploys only from main in the mobile-ota environment", () => {
    expect(ota.on.pull_request).toBeUndefined();
    expect(ota.on.push?.branches).toEqual(["main"]);
    expect(Object.keys(ota.jobs)).toEqual(["decide", "publish"]);
    expect(decideJob.if).toBe("github.ref == 'refs/heads/main'");
    expect(decideJob.environment).toBeUndefined();
    expect(publishJob.needs).toBe("decide");
    expect(publishJob.if).toBe(
      "github.ref == 'refs/heads/main' && needs.decide.outputs.should-publish == 'true'"
    );
    expect(publishJob.environment).toBe("mobile-ota");
  });

  test("never references the Android release keystore or the mobile-release environment", () => {
    const serialized = JSON.stringify(ota);
    expect(serialized).not.toMatch(/ANDROID_KEYSTORE_/);
    expect(serialized).not.toContain("mobile-release");
  });

  test("serializes only the publish job so skipped lockfile checks cannot evict queued mobile publishes", () => {
    expect(ota.concurrency).toBeUndefined();
    expect(decideJob.concurrency).toBeUndefined();
    expect(publishJob.concurrency).toEqual({
      group: "mobile-ota-main",
      "cancel-in-progress": false,
    });
  });

  test("is the single production OTA publisher so a late tag release cannot overwrite a newer main OTA", () => {
    expect(JSON.stringify(release)).not.toContain("publish-mobile-update.ts");
    expect(JSON.stringify(release)).not.toContain(
      "MOBILE_UPDATES_PUBLISH_TOKEN"
    );
    expect(JSON.stringify(release)).not.toContain("BLOB_READ_WRITE_TOKEN");
  });
});

describe("mobile-ota.yml waits for the server release", () => {
  test("runs when a production server release on main ends, whatever its result", () => {
    expect(ota.on.workflow_run).toEqual({
      workflows: [String(serverRelease.name)],
      types: ["completed"],
      branches: ["main"],
    });
    // The release's own jobs prove what is live, so a failed later job can't
    // hold an app back and a failed release can't let one out.
    expect(ota.permissions).toEqual({ actions: "read", contents: "read" });
  });

  test("reads the confirmation from a job that succeeds only for a release that stayed live", () => {
    const job = serverRelease.jobs[serverReleaseConfirmJob];
    // GitHub reports a job by its key only while it has no display name.
    expect(job?.name).toBeUndefined();
    const names = job?.steps.map(({ name }) => name) ?? [];
    expect(names).toContain("Record that the release passed its checks");
    const failure = job?.steps.find(
      ({ name }) => name === "Fail an uncommitted production cutover"
    );
    expect(failure?.if).toBe("always() && steps.verified.outcome != 'success'");
    expect(failure?.run).toBe("exit 1");
  });

  test("starts for every app input, from its own push or from a server release", () => {
    const appPaths = ota.on.push?.paths ?? [];
    const serverPaths = serverRelease.on.push?.paths ?? [];
    const matches = (patterns: readonly string[], file: string) =>
      patterns.reduce(
        (matched, pattern) =>
          pattern.startsWith("!")
            ? matched && !new Bun.Glob(pattern.slice(1)).match(file)
            : matched || new Bun.Glob(pattern).match(file),
        false
      );
    for (const file of [
      "apps/deskohub-mobile/app/_layout.tsx",
      "apps/deskohub-mobile/src/updates/ota-update.ts",
      "apps/deskohub-mobile/assets/icon.png",
      "apps/deskohub-mobile/messages/en-US.json",
      "apps/deskohub-mobile/package.json",
    ]) {
      expect({ file, app: matches(appPaths, file) }).toEqual({
        file,
        app: true,
      });
      // The website ships the same app as the PWA.
      expect({ file, server: matches(serverPaths, file) }).toEqual({
        file,
        server: true,
      });
    }
    for (const file of [
      "packages/workspace-customer-api/src/customer-pass-purchase-api.ts",
      "packages/i18n/messages/reservations/en-US.json",
      "bun.lock",
      "package.json",
      // The server installs with these, so none may count as app-only.
      ...new Bun.Glob("patches/**").scanSync({ cwd: repositoryRoot }),
      "patches/example.patch",
    ]) {
      expect({ file, server: matches(serverPaths, file) }).toEqual({
        file,
        server: true,
      });
    }
    for (const file of [
      "apps/deskohub-mobile/CHANGELOG.md",
      "apps/deskohub-mobile/src/booking/a.test.tsx",
      "apps/deskohub-mobile/src/booking/a.web.tsx",
      "apps/deskohub-mobile/src/booking/testing/fake.ts",
      "apps/deskohub-mobile/src/auth/web-sign-in.ts",
      "apps/deskohub-mobile/scripts/release/mobile-ota-release.ts",
      "docs/a.md",
    ]) {
      expect({ file, app: matches(appPaths, file) }).toEqual({
        file,
        app: false,
      });
    }
  });

  test("starts its own run only for the app's files, so shared ones always wait for a release", () => {
    for (const path of ota.on.push?.paths ?? []) {
      if (path.startsWith("!")) continue;
      expect(path).toMatch(
        /^(apps\/deskohub-mobile\/|\.github\/workflows\/mobile-ota\.yml$)/
      );
    }
  });

  test("skips the server check only when a person asks for it", () => {
    expect(ota.on.workflow_dispatch?.inputs).toMatchObject({
      commit: { type: "string", default: "" },
      "skip-server-check": { type: "boolean", default: false },
    });
  });
});

describe("mobile-ota.yml publish order", () => {
  test("checks out live main with full history in both jobs, so a stale event can't pin the history", () => {
    for (const [name, job] of [
      ["decide", decideJob],
      ["publish", publishJob],
    ] as const) {
      const checkout = job.steps.find((step) =>
        step.uses?.startsWith("actions/checkout@")
      );
      expect({ name, with: checkout?.with }).toEqual({
        name,
        with: {
          ref: "refs/heads/main",
          "fetch-depth": 0,
          "persist-credentials": false,
        },
      });
    }
  });

  test("selects the commit again inside the queue, builds that commit, and publishes only what is needed", async () => {
    const eas = (await Bun.file(
      resolve(import.meta.dir, "../../eas.json")
    ).json()) as {
      build: { production: { env?: Record<string, string> } };
    };
    const productionEnv = eas.build.production.env ?? {};
    expect(productionEnv.MOBILE_UPDATES_CODE_SIGNING).toBe("required");
    expect(publishJob.env).toMatchObject(productionEnv);

    const ordered = [
      "Select the commit the live server covers",
      "Check out the selected commit",
      "Install the selected commit's dependencies",
      "Generate the app sources the APK build generated",
      "Read what installed apps receive now",
      "Decide which platforms need the selected commit",
      "Publish the over-the-air update",
    ];
    const names = publishJob.steps.map(({ name }) => name);
    expect(names.filter((name) => ordered.includes(name ?? ""))).toEqual(
      ordered
    );
    const step = (name: string) =>
      publishJob.steps.find((candidate) => candidate.name === name);

    // Both jobs decide by the same rule.
    expect(step("Select the commit the live server covers")).toEqual(
      decideJob.steps.find(({ id }) => id === "select")
    );
    for (const name of ordered.slice(1)) {
      expect(step(name)?.if).toStartWith(
        "steps.select.outputs.should-publish == 'true'"
      );
    }
    const publish = step("Publish the over-the-air update");
    expect(publish?.if).toEndWith("steps.platforms.outputs.platforms != ''");

    // An update exported with other settings than the check resolves would
    // land on another runtime version than the one compared.
    const { BLOB_READ_WRITE_TOKEN, PLATFORMS, ...shared } = publish?.env ?? {};
    expect(BLOB_READ_WRITE_TOKEN).toBeDefined();
    expect(PLATFORMS).toBeDefined();
    expect(step("Read what installed apps receive now")?.env).toEqual(shared);
  });
});
