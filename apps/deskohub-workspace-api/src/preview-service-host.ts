import type { PreviewTaskPublicationInput } from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publication";
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import { previewRuntimeBindingVariable as bindingVariable } from "@deskohub/workspace-cloud-run/preview-environment";
import { maxPreviewBindingBytes } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import type { HttpRouter } from "effect/http";
import type * as Layer from "effect/Layer";
import { previewHealthRoutes } from "./preview-environment-routes";
import {
  type PreviewServiceStartupInput,
  previewServiceStartup,
} from "./preview-service-startup";

/** Fields only the mounted record may supply. */
const recordFields = ["binding", "expected", "target", "origin", "deployment"];

type WithoutBinding<Input> = Input extends unknown
  ? Omit<Input, "binding">
  : never;

/**
 * A preview container supplies its role, the role's own
 * dependencies, its container env and its database URL. `env` must carry
 * `WORKSPACE_PREVIEW_RUNTIME_BINDING`, the canonical UTF-8 JSON record of the
 * pinned Secret Manager version, as its own plain string field.
 */
export type PreviewServiceHostInput<E = never, R = never> = WithoutBinding<
  PreviewServiceStartupInput<E, R>
>;

const plainFields = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? ownDataFields(value)
    : undefined;

/** The record's bytes, when `text` is well-formed text within the bound. */
const recordBytes = (text: unknown) => {
  if (
    typeof text !== "string" ||
    text.length === 0 ||
    text.length > maxPreviewBindingBytes ||
    !text.isWellFormed()
  )
    return undefined;
  const bytes = new TextEncoder().encode(text);
  return bytes.length <= maxPreviewBindingBytes ? bytes : undefined;
};

/**
 * The router one preview container serves, from its own configuration only.
 * Offline: reads `input` once, never runs a getter, and reads nothing from
 * the process, a request or the network.
 *
 * Takes the binding record from `env.WORKSPACE_PREVIEW_RUNTIME_BINDING` and
 * removes it from the env the runtime sees. `previewServiceStartup` then
 * checks the record is canonical and matches the role, env and database.
 *
 * Any missing or malformed record, a separately supplied binding, target or
 * origin, an accessor, inherited or symbol field, or a non-text env value
 * answers `GET /healthz` and `GET /health` with an empty private 503 and
 * builds no API or consumer.
 */
export const previewServiceHost = <E = never, R = never>(
  input: PreviewServiceHostInput<E, R>,
  publication?: Pick<PreviewTaskPublicationInput, "access" | "transport">
): Layer.Layer<never, E, R | HttpRouter.HttpRouter> => {
  try {
    const fields = plainFields(input);
    if (!fields || recordFields.some((key) => Object.hasOwn(fields, key)))
      return previewHealthRoutes(false);
    const env = plainFields(fields.env);
    if (!env || !Object.hasOwn(env, bindingVariable))
      return previewHealthRoutes(false);
    const { [bindingVariable]: record, ...runtimeEnv } = env;
    const binding = recordBytes(record);
    if (
      !binding ||
      !Object.values(runtimeEnv).every(
        (value) => value === undefined || typeof value === "string"
      )
    )
      return previewHealthRoutes(false);
    const startup = {
      ...fields,
      env: Object.freeze(runtimeEnv),
      binding,
    } as unknown as PreviewServiceStartupInput<E, R>;
    return previewServiceStartup(startup, publication);
  } catch {
    return previewHealthRoutes(false);
  }
};
