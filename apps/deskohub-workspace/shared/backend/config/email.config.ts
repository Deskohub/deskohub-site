import {
  makeWorkspaceEmailLayer as makeWorkspaceEmailLayerReportingTo,
  WorkspaceEmailLayer as WorkspaceEmailLayerReportingTo,
} from "@deskohub/workspace-backend/shared/backend/config/email.config";
import { Layer } from "effect";
import type { WorkspaceDatabase } from "@/db/database.service";
import { WorkspaceServerAnalyticsLayer } from "@/shared/backend/analytics/server-analytics.service";

export { workspaceDefaultFromAddress } from "@deskohub/workspace-backend/shared/backend/config/email.config";

/** The Workspace email service over `database`, reporting to Workspace analytics. */
export const makeWorkspaceEmailLayer = (
  database: Layer.Layer<WorkspaceDatabase>
) =>
  makeWorkspaceEmailLayerReportingTo(database).pipe(
    Layer.provide(WorkspaceServerAnalyticsLayer)
  );

/** The Workspace email service over the deployment's database. */
export const WorkspaceEmailLayer = WorkspaceEmailLayerReportingTo.pipe(
  Layer.provide(WorkspaceServerAnalyticsLayer)
);
