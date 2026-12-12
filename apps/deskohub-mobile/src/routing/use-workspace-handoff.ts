import { useCallback, useEffect, useRef } from "react";
import { AppState, Platform } from "react-native";
import type { AppLocale } from "../i18n/app-locale";
import { openWorkspacePage } from "./open-workspace-page";

/** A new browser tab opens immediately. Refresh on return, once, even
 * when both the app lifecycle and browser visibility events fire. */
export function useWorkspaceHandoff(refresh: () => void) {
  const refreshOnReturn = useRef(false);
  const refreshWhenVisible = useCallback(() => {
    if (refreshOnReturn.current) {
      refreshOnReturn.current = false;
      refresh();
    }
  }, [refresh]);

  useEffect(() => {
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") refreshWhenVisible();
    });
    const visibilityChanged = () => {
      if (document.visibilityState === "visible") refreshWhenVisible();
    };
    if (Platform.OS === "web")
      document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      appState.remove();
      if (Platform.OS === "web")
        document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [refreshWhenVisible]);

  return async (path: string, locale?: AppLocale) => {
    refreshOnReturn.current = true;
    try {
      const result = await openWorkspacePage(path, locale);
      if (result.type !== "opened") refreshWhenVisible();
    } catch (error) {
      refreshOnReturn.current = false;
      throw error;
    }
  };
}
