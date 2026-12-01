import type { AppRouteHandlerRoutes, AppRoutes } from "./.next/types/routes";

declare module "@/shared/utils/app-routes" {
  interface AppRouteRegistry {
    readonly pages: AppRoutes;
    readonly routeHandlers: AppRouteHandlerRoutes;
  }
}
