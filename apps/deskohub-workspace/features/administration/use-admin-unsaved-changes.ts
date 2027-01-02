"use client";

import {
  createContext,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { m } from "@/features/administration/i18n";
import { useUnsavedChanges } from "@/shared/components/unsaved-changes-guard";
import { useRouteLocale } from "@/shared/i18n/route-locale";

type ScopedGuardRegistration = {
  readonly discard?: () => void;
  readonly enabled: () => boolean;
  readonly isDirty: () => boolean;
  readonly message: () => string;
  readonly resetForm?: () => void;
};

type UnsavedChangesScope = {
  readonly confirmDiscard: () => boolean;
  readonly register: (registration: ScopedGuardRegistration) => () => void;
};

const UnsavedChangesScopeContext = createContext<UnsavedChangesScope | null>(
  null
);

function confirmAndDiscardRegistrations(
  registrations: ReadonlySet<ScopedGuardRegistration>
): boolean {
  let prompted = false;
  for (const registration of registrations) {
    if (registration.enabled() && registration.isDirty()) {
      prompted = true;
      if (!window.confirm(registration.message())) return false;
      break;
    }
  }
  if (prompted) {
    flushSync(() => {
      for (const registration of registrations) {
        registration.resetForm?.();
        registration.discard?.();
      }
    });
  }
  return true;
}

/**
 * Provides a local unsaved-changes scope for a dialog or inline editor panel
 * so closing it asks only about forms mounted inside it.
 */
export const AdminUnsavedChangesScopeProvider =
  UnsavedChangesScopeContext.Provider;

/**
 * Tracks forms registered via `useAdminUnsavedChanges` inside a dialog or
 * expandable editor so dismissal (Escape, outside click, Close, collapse) asks
 * first when dirty, resets the discarded form synchronously on confirm, and
 * closes immediately when clean or after saving.
 */
export function useAdminUnsavedChangesScope() {
  const registrationsRef = useRef(new Set<ScopedGuardRegistration>());
  const [scope] = useState<UnsavedChangesScope>(() => ({
    confirmDiscard: () =>
      confirmAndDiscardRegistrations(registrationsRef.current),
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
  formRef,
  isDirty,
  message,
  onDiscard,
}: {
  readonly dirty: boolean;
  readonly enabled?: boolean;
  /** Owning `<form>` to reset natively on discard so local draft controls clear. */
  readonly formRef?: RefObject<HTMLFormElement | null>;
  /** Optional live check for forms that compare values against a saved baseline. */
  readonly isDirty?: () => boolean;
  readonly message?: string;
  /** Resets the form back to its clean state when staff confirm discarding it. */
  readonly onDiscard?: () => void;
}) {
  const locale = useRouteLocale();
  const scope = useContext(UnsavedChangesScopeContext);
  const resolvedMessage =
    message ?? m.shellUnsavedChangesLeaveConfirm({}, { locale });
  const checkDirty = isDirty ?? (() => dirty);
  const optionsRef = useRef({
    discard: onDiscard,
    enabled,
    formRef,
    isDirty: checkDirty,
    message: resolvedMessage,
  });
  const [registration] = useState<ScopedGuardRegistration>(() => ({
    discard: () => optionsRef.current.discard?.(),
    enabled: () => optionsRef.current.enabled,
    isDirty: () => optionsRef.current.isDirty(),
    message: () => optionsRef.current.message,
    resetForm: () => optionsRef.current.formRef?.current?.reset(),
  }));

  useLayoutEffect(() => {
    optionsRef.current = {
      discard: onDiscard,
      enabled,
      formRef,
      isDirty: checkDirty,
      message: resolvedMessage,
    };
  });

  useUnsavedChanges({
    enabled,
    isDirty: checkDirty,
    message: resolvedMessage,
  });

  useEffect(() => {
    if (!scope) return;
    return scope.register(registration);
  }, [registration, scope]);

  const confirmDiscard = () =>
    scope
      ? scope.confirmDiscard()
      : confirmAndDiscardRegistrations(new Set([registration]));

  return { confirmDiscard };
}
