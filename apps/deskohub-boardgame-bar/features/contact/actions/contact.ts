"use server";

import { Effect, Layer } from "effect";
import { z } from "zod/v4";
import { ContactService } from "@/features/contact/backend/contact.service";
import {
  type ContactData,
  type ContactFormData,
  getContactSchema,
} from "@/features/contact/schemas/contact";
import { baseLocale, isLocale, type Locale, locales } from "@/features/i18n";
import { requestLocaleScope } from "@/features/i18n/utils/setup-server";
import { createEffectSafeAction } from "@/shared/backend/utils/effect-safe-action";

const contactLayer = ContactService.Live.pipe(Layer.orDie);

const deliverContactMessage = (input: ContactData, locale: Locale) =>
  Effect.gen(function* () {
    yield* Effect.annotateLogsScoped({ input, locale });
    yield* Effect.logInfo("Contact form action started");

    const service = yield* ContactService;
    const submission = yield* service.submit(input, locale).pipe(
      Effect.tapError((error) =>
        Effect.logError("Contact form action service submit failed", {
          error,
          input,
          locale,
        })
      )
    );
    yield* Effect.annotateLogsScoped({ submission });

    yield* Effect.logInfo(
      `Contact form submitted: ${submission.submittedAt} for locale: ${locale}`
    );

    const result = {
      message: "Contact form submitted successfully",
      submissionId: submission.submittedAt,
    };
    yield* Effect.annotateLogsScoped({ result });
    yield* Effect.logDebug("Contact form action completed");

    return result;
  }).pipe(
    Effect.scoped,
    Effect.tapError((error) =>
      Effect.logError("Contact form action failed", { error, input, locale })
    ),
    Effect.withSpan("submitContactForm", {
      attributes: {
        locale,
        input,
      },
    })
  );

const _submitContactForm = createEffectSafeAction(
  getContactSchema(),
  (input, { locale }) => deliverContactMessage(input, locale),
  contactLayer
);

// Without scripts the page's language arrives with the form; the locale cookie
// may never have been set.
const _submitLocalizedContactForm = createEffectSafeAction(
  getContactSchema().extend({ locale: z.enum(locales) }),
  ({ locale, ...input }) => deliverContactMessage(input, locale),
  contactLayer
);

// Export an explicitly async wrapper that Next.js will recognize
export const submitContactForm = async (
  ...args: Parameters<typeof _submitContactForm>
) => {
  "use server";
  return await _submitContactForm(...args);
};

/** What the page shows after the browser itself sent the form. */
export type NativeContactState =
  | { readonly status: "idle" | "sent" }
  | {
      readonly status: "invalid" | "failed";
      readonly values: ContactFormData;
      readonly errors?: Partial<
        Record<keyof ContactFormData, { type: "server"; message: string }>
      >;
    };

/** Takes the form from a browser that hasn't run the page's scripts. */
export const submitContactFormNatively = async (
  _previous: NativeContactState,
  formData: FormData
): Promise<NativeContactState> => {
  "use server";
  const read = (name: keyof ContactFormData | "locale") => {
    const value = formData.get(name);
    return typeof value === "string" ? value : "";
  };
  const submittedLocale = read("locale");
  const locale = isLocale(submittedLocale) ? submittedLocale : baseLocale;
  const values = {
    name: read("name"),
    email: read("email"),
    phone: read("phone"),
    message: read("message"),
  };

  const validation = await requestLocaleScope.runWithLocale(locale, () =>
    getContactSchema().safeParse(values)
  );
  if (!validation.success) {
    const { fieldErrors } = z.flattenError(validation.error);
    const error = (messages: readonly string[] | undefined) =>
      messages?.[0] === undefined
        ? undefined
        : { type: "server" as const, message: messages[0] };
    return {
      status: "invalid",
      values,
      errors: {
        name: error(fieldErrors.name),
        email: error(fieldErrors.email),
        phone: error(fieldErrors.phone),
        message: error(fieldErrors.message),
      },
    };
  }

  const result = await _submitLocalizedContactForm({
    ...validation.data,
    locale,
  });
  return result.data ? { status: "sent" } : { status: "failed", values };
};
