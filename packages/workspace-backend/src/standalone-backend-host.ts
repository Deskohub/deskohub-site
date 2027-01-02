import { Layer } from "effect";
import { StandaloneHostFeatureFlagSources } from "./features/feature-flags/backend/standalone-feature-flag-sources";
import { ConfiguredCloudTasksPublisher } from "./shared/backend/queue/configured-cloud-tasks-publisher";

/**
 * The queue and flag sources of a process outside Next.js: Cloud Tasks, and
 * flag definitions the process reads itself.
 */
export const StandaloneBackendHost = Layer.merge(
  ConfiguredCloudTasksPublisher,
  StandaloneHostFeatureFlagSources
);
