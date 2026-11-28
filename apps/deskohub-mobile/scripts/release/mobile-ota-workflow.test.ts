import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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
    readonly workflow_dispatch?: unknown;
  };
};

const readWorkflow = (name: string) =>
  Bun.YAML.parse(
    readFileSync(
      resolve(import.meta.dir, "../../../../.github/workflows", name),
      "utf8"
    )
  ) as Workflow;

const ota = readWorkflow("mobile-ota.yml");
const release = readWorkflow("mobile-release.yml");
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

describe("mobile-ota.yml path scoping", () => {
  const paths = ota.on.push?.paths ?? [];

  test("triggers on mobile runtime inputs and lockfile/patches while excluding docs, tests, web-only files, and website paths", () => {
    expect(paths).toContain(".github/workflows/mobile-ota.yml");
    expect(paths).toContain("apps/deskohub-mobile/app/**");
    expect(paths).toContain("apps/deskohub-mobile/src/**");
    expect(paths).toContain("apps/deskohub-mobile/assets/**");
    expect(paths).toContain("apps/deskohub-mobile/messages/**");
    expect(paths).toContain("bun.lock");
    expect(paths).toContain("package.json");
    expect(paths).toContain("patches/**");
    expect(paths).toContain("!**/*.md");
    expect(paths).toContain("!**/*.test.*");
    expect(paths).toContain("!**/*.spec.*");
    expect(paths).toContain("!**/testing/**");
    expect(paths).toContain("!**/*.web.*");
    expect(paths).toContain("!apps/deskohub-mobile/src/auth/web-sign-in.ts");
    expect(paths).toContain(
      "!apps/deskohub-mobile/src/auth/web-sign-in-failure.ts"
    );

    for (const pattern of paths) {
      expect(pattern).not.toStartWith("apps/deskohub-workspace/");
      expect(pattern).not.toStartWith("apps/deskohub-boardgame-bar/");
      expect(pattern).not.toStartWith("apps/dhw/");
      expect(pattern).not.toStartWith(".agents/");
      expect(pattern).not.toStartWith("docs/");
      expect(pattern).not.toBe("apps/deskohub-mobile/**");
    }
  });

  test("covers every workspace package that apps/deskohub-mobile depends on", async () => {
    const manifest = (await Bun.file(
      resolve(import.meta.dir, "../../package.json")
    ).json()) as {
      dependencies?: Record<string, string>;
    };
    const workspaceDeps = Object.entries(manifest.dependencies ?? {})
      .filter(([, version]) => version.startsWith("workspace:"))
      .map(([name]) => name.replace(/^@deskohub\//, ""));

    expect(workspaceDeps.length).toBeGreaterThan(0);
    for (const pkg of workspaceDeps) {
      expect(paths).toContain(`packages/${pkg}/src/**`);
      expect(paths).toContain(`packages/${pkg}/package.json`);
    }
  });
});

describe("mobile-ota.yml publish order and authoritative main checkout", () => {
  test("checks out explicit refs/heads/main with full history in both decide and publish so stale event SHAs cannot reset origin/main or overwrite newer OTAs", () => {
    for (const [name, job] of [
      ["decide", decideJob],
      ["publish", publishJob],
    ] as const) {
      const checkout = job.steps.find((step) =>
        step.uses?.startsWith("actions/checkout@")
      );
      expect({
        name,
        ref: checkout?.with?.ref,
        fetchDepth: checkout?.with?.["fetch-depth"],
        persistCredentials: checkout?.with?.["persist-credentials"],
      }).toEqual({
        name,
        ref: "refs/heads/main",
        fetchDepth: 0,
        persistCredentials: false,
      });
    }
  });

  test("resolves the app config with eas.json's production env, verifies the event commit on live main, generates catalogs, then publishes", async () => {
    const eas = (await Bun.file(
      resolve(import.meta.dir, "../../eas.json")
    ).json()) as {
      build: { production: { env?: Record<string, string> } };
    };
    const productionEnv = eas.build.production.env ?? {};
    expect(productionEnv.MOBILE_UPDATES_CODE_SIGNING).toBe("required");
    expect(publishJob.env).toMatchObject(productionEnv);

    const indexOf = (matches: (step: Step) => boolean) => {
      const index = publishJob.steps.findIndex(matches);
      expect(index).toBeGreaterThanOrEqual(0);
      return index;
    };
    const currentCheck = indexOf(
      (step) => step.name === "Verify the event commit is on live main"
    );
    const install = indexOf(
      (step) => step.run === "bun install --frozen-lockfile"
    );
    const generate = indexOf(
      (step) =>
        step["working-directory"] === "apps/deskohub-mobile" &&
        step.run === "bun run eas-build-post-install"
    );
    const publish = indexOf(
      (step) => step.name === "Publish the over-the-air update"
    );
    expect(currentCheck).toBeLessThan(install);
    expect(install).toBeLessThan(generate);
    expect(generate).toBeLessThan(publish);

    expect(publishJob.steps[currentCheck]?.run).toContain("verify-on-main");
    const guard = "steps.current.outputs.should-publish == 'true'";
    expect(publishJob.steps[install]?.if).toBe(guard);
    expect(publishJob.steps[generate]?.if).toBe(guard);
    expect(publishJob.steps[publish]?.if).toBe(guard);
    expect(publishJob.steps[publish]?.run).toBe(
      "bun scripts/publish-mobile-update.ts --project ../deskohub-mobile --target https://workspace.deskohub.cz"
    );
  });
});
