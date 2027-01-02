import { describe, expect, test } from "bun:test";
import { Config, Effect, identity, Layer } from "effect";
import { disabledPreviewTaskPublication } from "./backend/queue/preview-task-publication";
import {
  allPreviewMarkerCases,
  installedPreviewStatement,
  validTaskPublicationFor,
} from "./preview-host-markers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "./preview-runtime.test-utils";
import {
  requireProvenHost,
  type WorkspaceHostKind,
  workspaceHost,
} from "./workspace-host";

const runtime = runtimeFor(1878, "api");
const sibling = runtimeFor(18780, "api");
const markers = allPreviewMarkerCases(runtime);
const [installed] = markers;
if (!installed) throw new Error("Missing the installed providers");
const providers = installed.layer;
const previewSettings = configured(runtimeSettingsFor(runtime));

/** Reads one host setting, and reports whether the read ran at all. */
const readOn = async (kind: WorkspaceHostKind, host: Layer.Layer<never>) => {
  let reads = 0;
  const read = Effect.tap(Config.String("DATABASE_URL"), () =>
    Effect.sync(() => {
      reads += 1;
    })
  );
  const result = await Effect.runPromise(
    requireProvenHost(identity).pipe(
      Effect.flatMap((onProvenHost) => onProvenHost(read)),
      Effect.result,
      Effect.provide(Layer.merge(workspaceHost(kind), host))
    )
  );
  return { reads, answered: result._tag === "Success" };
};

const answered = { reads: 1, answered: true };
const refused = { reads: 0, answered: false };

describe("a host that states it is ordinary", () => {
  test("reads with its own settings", async () => {
    expect(
      await readOn(
        "ordinary",
        configured({ DATABASE_URL: "postgres://ordinary.test" })
      )
    ).toEqual(answered);
  });

  test.each(markers)("is refused while it holds $name", async ({ layer }) => {
    for (const settings of [
      previewSettings,
      configured({
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        DATABASE_URL: "postgres://ordinary.test",
      }),
    ]) {
      expect(await readOn("ordinary", Layer.merge(layer, settings))).toEqual(
        refused
      );
    }
  });
});

describe("a host that states it is an installed preview", () => {
  test.each(markers)("$name", async ({ name, layer }) => {
    expect(
      await readOn("installed-preview", Layer.merge(layer, previewSettings))
    ).toEqual(
      name === "full installed preview (both valid markers)"
        ? answered
        : refused
    );
  });

  test("answers when its own installation publishes no tasks", async () => {
    expect(
      await readOn(
        "installed-preview",
        Layer.mergeAll(
          providers,
          installedPreviewStatement(bindingFor(runtime)),
          previewSettings
        )
      )
    ).toEqual(answered);
  });

  test.each([
    ["publication", validTaskPublicationFor(sibling, "api")],
    [
      "disabled publication",
      disabledPreviewTaskPublication({
        binding: bindingFor(sibling),
        role: "api",
      }),
    ],
    [
      "worker's disabled publication",
      disabledPreviewTaskPublication({
        binding: bindingFor(runtime),
        role: "tasks-worker",
      }),
    ],
    [
      "malformed disabled publication",
      disabledPreviewTaskPublication({
        binding: new Uint8Array(),
        role: "api",
      }),
    ],
  ])("is refused with another installation's %s", async (_, publication) => {
    expect(
      await readOn(
        "installed-preview",
        Layer.mergeAll(providers, publication, previewSettings)
      )
    ).toEqual(refused);
  });

  test("is refused without an installation, or with production settings", async () => {
    expect(await readOn("installed-preview", previewSettings)).toEqual(refused);
    expect(
      await readOn(
        "installed-preview",
        Layer.mergeAll(
          providers,
          validTaskPublicationFor(runtime, "api"),
          configured({
            WORKSPACE_DEPLOYMENT_STAGE: "production",
            DATABASE_URL: "postgres://ordinary.test",
          })
        )
      )
    ).toEqual(refused);
  });
});

test("an unproven host is refused whatever it holds", async () => {
  for (const host of [
    configured({ DATABASE_URL: "postgres://ordinary.test" }),
    ...markers.map(({ layer }) => Layer.merge(layer, previewSettings)),
  ]) {
    expect(await readOn("unproven", host)).toEqual(refused);
  }
});
