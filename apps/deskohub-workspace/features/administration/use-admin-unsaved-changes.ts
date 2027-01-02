"use client";

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { m } from "@/features/administration/i18n";
import { useUnsavedChanges } from "@/shared/components/unsaved-changes-guard";
import { useRouteLocale } from "@/shared/i18n/route-locale";

type ScopedGuardRegistration = {
  readonly enabled: () => boolean;
  readonly isDirty: () => boolean;
  readonly message: () => string;
};

type UnsavedChangesScope = {
  readonly register: (registration: ScopedGuardRegistration) => () => void;
};

const UnsavedChangesScopeContext = createContext<UnsavedChangesScope | null>(
  null
);

/**
 * Provides a local unsaved-changes scope for a dialog or inline editor panel
 * so closing it asks only about forms mounted inside it.
 */
export const AdminUnsavedChangesScopeProvider =
  UnsavedChangesScopeContext.Provider;

/**
 * Tracks forms registered via `useAdminUnsavedChanges` inside a dialog or
 * expandable editor so dismissal (Escape, outside click, Close, collapse) asks
 * first when dirty and closes immediately when clean or after saving.
 */
export function useAdminUnsavedChangesScope() {
  const registrationsRef = useRef(new Set<ScopedGuardRegistration>());
  const [scope] = useState<UnsavedChangesScope>(() => ({
    register: (registration) => {
      registrationsRef.current.add(registration);
      return () => {
        registrationsRef.current.delete(registration);
      };
    },
  }));
  const confirmDiscard = () => {
    for (const registration of registrationsRef.current) {
      if (registration.enabled() && registration.isDirty()) {
        return window.confirm(registration.message());
      }
    }
    return true;
  };
  return { scope, confirmDiscard };
}

/**
 * Registers an administration editor with both the layout's
 * `UnsavedChangesProvider` and any enclosing `AdminUnsavedChangesScopeProvider`
 * using the administration shell's localized discard prompt.
 */
export function useAdminUnsavedChanges({
  dirty,
  enabled = true,
  isDirty,
  message,
}: {
  readonly dirty: boolean;
  readonly enabled?: boolean;
  /** Optional live check for forms that compare values against a saved baseline. */
  readonly isDirty?: () => boolean;
  readonly message?: string;
}) {
  const locale = useRouteLocale();
  const scope = useContext(UnsavedChangesScopeContext);
  const resolvedMessage =
    message ?? m.shellUnsavedChangesLeaveConfirm({}, { locale });
  const checkDirty = isDirty ?? (() => dirty);
  const optionsRef = useRef({
    enabled,
    isDirty: checkDirty,
    message: resolvedMessage,
  });
  const [registration] = useState<ScopedGuardRegistration>(() => ({
    enabled: () => optionsRef.current.enabled,
    isDirty: () => optionsRef.current.isDirty(),
    message: () => optionsRef.current.message,
  }));

  useLayoutEffect(() => {
    optionsRef.current = {
      enabled,
      isDirty: checkDirty,
      message: resolvedMessage,
    };
  });

  useEffect(() => {
    if (!scope) return;
    return scope.register(registration);
  }, [registration, scope]);

  useUnsavedChanges({
    enabled,
    isDirty: checkDirty,
    message: resolvedMessage,
  });
}
