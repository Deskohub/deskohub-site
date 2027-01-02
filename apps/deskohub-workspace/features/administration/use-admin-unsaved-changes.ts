"use client";

import { m } from "@/features/administration/i18n";
import { useUnsavedChanges } from "@/shared/components/unsaved-changes-guard";
import { useRouteLocale } from "@/shared/i18n/route-locale";

/**
 * Registers an administration editor with the layout's `UnsavedChangesProvider`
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
  useUnsavedChanges({
    enabled,
    isDirty: isDirty ?? (() => dirty),
    message: message ?? m.shellUnsavedChangesLeaveConfirm({}, { locale }),
  });
}
