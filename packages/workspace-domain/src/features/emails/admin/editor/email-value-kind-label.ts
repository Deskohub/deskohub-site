import * as m from "@deskohub/i18n/administration/paraglide/messages";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import type { EmailValueKind } from "@deskohub/workspace-domain/features/emails/admin/editor/email-value-options";

const kindLabels = {
  scalar: m.emailsEditorValuesKindScalar,
  record: m.emailsEditorValuesKindRecord,
  list: m.emailsEditorValuesKindList,
  discount: m.emailsEditorValuesKindDiscount,
  trigger: m.emailsEditorValuesKindTrigger,
} as const satisfies Record<
  EmailValueKind,
  typeof m.emailsEditorValuesKindList
>;

/** What a value yields, in the administrator's language. */
export const emailValueKindLabel = (
  kind: EmailValueKind,
  locale: Locale
): string => kindLabels[kind]({}, { locale });
