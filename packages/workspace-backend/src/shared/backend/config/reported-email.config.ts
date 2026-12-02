import { Layer } from "effect";
import { WorkspaceServerAnalyticsLayer } from "../analytics/workspace-server-analytics";
import {
  WorkspaceEmailLayer,
  WorkspaceEmailOverDatabase,
} from "./email.config";

/** The Workspace email service, reporting to the server's analytics. */
export const ReportedWorkspaceEmail = {
  /** Over the caller's `WorkspaceDatabase`. */
  LiveOverDatabase: WorkspaceEmailOverDatabase.pipe(
    Layer.provide(WorkspaceServerAnalyticsLayer)
  ),
  /** Over the deployment's database. */
  Live: WorkspaceEmailLayer.pipe(Layer.provide(WorkspaceServerAnalyticsLayer)),
} as const;
