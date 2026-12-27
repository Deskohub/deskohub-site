import { previewRuntimeVariables } from "@deskohub/workspace-cloud-run/preview-environment-proof";
import { Config, Schema } from "effect";

/** Only the API and tasks worker use application providers and publish tasks. */
const applicationRole = Schema.Literals(["api", "tasks-worker"]);
export type PreviewApplicationRole = typeof applicationRole.Type;
export const isPreviewApplicationRole = Schema.is(applicationRole);

/** Read the active host's settings each time a preview service is used. */
export const previewRuntimeSettings = Config.all({
  env: Config.all(
    Object.fromEntries(
      previewRuntimeVariables.map((name) => [name, Config.String(name)])
    )
  ),
  databaseUrl: Config.Redacted("DATABASE_URL"),
});
