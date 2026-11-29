import { GoogleCalendarWorkspaceLimitationsService } from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import { Layer } from "effect";
import {
  CalendarResourceConfigLive,
  WorkspaceGoogleCalendarLayer,
} from "@/shared/backend/config/google-calendar.config";

export {
  GoogleCalendarWorkspaceLimitationsService,
  WorkspaceCalendarLimitation,
} from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";

export const GoogleCalendarWorkspaceLimitationsLive =
  GoogleCalendarWorkspaceLimitationsService.Default.pipe(
    Layer.provide(
      Layer.merge(CalendarResourceConfigLive, WorkspaceGoogleCalendarLayer)
    )
  );
