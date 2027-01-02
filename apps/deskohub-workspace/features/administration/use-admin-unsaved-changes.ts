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
import {
  type UnsavedChangesRegistration,
  useConfirmDiscardChanges,
  useUnsavedChanges,
} from "@/shared/components/unsaved-changes-guard";
import { useRouteLocale } from "@/shared/i18n/route-locale";

type ConfirmDiscardOptions = {
  /**
   * Covers the single same-document history traverse triggered immediately
   * after this confirmation (e.g. an intercepted dialog calling `router.back()`),
   * without waiving unrelated dirty editors outside this scope.
   */
  readonly allowNextTraverse?: boolean;
};

type UnsavedChangesScope = {
  readonly confirmDiscard: (options?: ConfirmDiscardOptions) => boolean;
  readonly register: (registration: UnsavedChangesRegistration) => () => void;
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
  const confirmGlobal = useConfirmDiscardChanges();
  const confirmGlobalRef = useRef(confirmGlobal);
  useLayoutEffect(() => {
    confirmGlobalRef.current = confirmGlobal;
  });
  const registrationsRef = useRef(new Set<UnsavedChangesRegistration>());
  const [scope] = useState<UnsavedChangesScope>(() => ({
    confirmDiscard: (options) =>
      confirmGlobalRef.current({
        allowNextTraverse: options?.allowNextTraverse,
        registrations: registrationsRef.current,
      }),
    register: (registration) => {
      registrationsRef.current.add(registration);
      return () => {
        registrationsRef.current.delete(registration);
      };
    },
  }));
  return { scope, confirmDiscard: scope.confirmDiscard };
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
  const confirmGlobal = useConfirmDiscardChanges();
  const resolvedMessage =
    message ?? m.shellUnsavedChangesLeaveConfirm({}, { locale });
  const checkDirty = isDirty ?? (() => dirty);

  const registration = useUnsavedChanges({
    enabled,
    isDirty: checkDirty,
    message: resolvedMessage,
  });

  useEffect(() => {
    if (!scope) return;
    return scope.register(registration);
  }, [registration, scope]);

  const confirmDiscard = (options?: ConfirmDiscardOptions) =>
    scope
      ? scope.confirmDiscard(options)
      : confirmGlobal({
          allowNextTraverse: options?.allowNextTraverse,
          registrations: new Set([registration]),
        });

  return { confirmDiscard };
}
