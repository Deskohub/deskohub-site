"use client";

import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import { Schema } from "effect";
import { Loader2 } from "lucide-react";
import type { FormEvent } from "react";
import { type UseFormReturn, useForm } from "react-hook-form";
import isEmail from "validator/lib/isEmail.js";
import type { SignInEmailFailure } from "@/features/account/auth-return";
import { AuthCard } from "@/features/account/components/auth-card";
import { SignInAlternativeMethods } from "@/features/account/components/sign-in-alternative-methods";
import { signInEmailFailureMessage } from "@/features/account/components/sign-in-email-failure-message";
import type { GoogleSignInFailure } from "@/features/account/google-sign-in";
import type { SignInNotice, SignInPurpose } from "@/features/account/routes";
import { type Locale, m } from "@/features/i18n";
import { PageForm } from "@/shared/components/page-form";
import { Button } from "@/shared/components/ui/button";
import { DangerFormMessage } from "@/shared/components/ui/danger-form-message";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
} from "@/shared/components/ui/form";
import { Input } from "@/shared/components/ui/input";

const signInEmailMaximumLength = 255;

const createSignInFormSchema = (locale: Locale) =>
  Schema.Struct({
    email: Schema.Trim.check(
      Schema.isNonEmpty({
        message: m.contactValidationEmailRequired({}, { locale }),
      }),
      Schema.isMaxLength(signInEmailMaximumLength, {
        message: m.contactValidationEmailMaximum(
          { max: signInEmailMaximumLength },
          { locale }
        ),
      }),
      Schema.makeFilter((value) => isEmail(value), {
        message: m.contactValidationEmailInvalid({}, { locale }),
      })
    ),
  });

type SignInFormSchema = ReturnType<typeof createSignInFormSchema>;
type SignInFormInput = SignInFormSchema["Encoded"];
export type SignInFormValues = SignInFormSchema["Type"];

export type SignInEmailForm = UseFormReturn<
  SignInFormInput,
  unknown,
  SignInFormValues
>;

/** The sign-in email form, validated in the visitor's locale on submit. */
export function useSignInEmailForm(
  locale: Locale,
  email = ""
): SignInEmailForm {
  return useForm<SignInFormInput, unknown, SignInFormValues>({
    defaultValues: { email },
    mode: "onSubmit",
    reValidateMode: "onChange",
    resolver: effectSchemaResolver(createSignInFormSchema(locale)),
  });
}

type SignInEmailStepProps = {
  readonly locale: Locale;
  readonly form: SignInEmailForm;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  /** Receives the email field, which takes focus after a view change. */
  readonly emailRef: (element: HTMLElement | null) => void;
  readonly ready: boolean;
  readonly emailSubmitCount: number;
  readonly failure: SignInEmailFailure | null;
  readonly googleEnabled: boolean;
  readonly googleCallbackFailure: GoogleSignInFailure | null;
  readonly onClearGoogleCallbackFailure: () => void;
  readonly onAlternativePendingChange: (pending: boolean) => void;
  readonly alternativePending: boolean;
  readonly passkeysEnabled: boolean;
  readonly privateEmail?: boolean;
  readonly purpose: SignInPurpose | undefined;
  readonly returnTo: string | undefined;
  /** The notice shown above the form, which also describes the field. */
  readonly notice: SignInNotice | undefined;
  /** Whether the notice's live region may show its text yet. */
  readonly noticeRegionMounted: boolean;
};

/**
 * The email step of sign-in: the form that sends the sign-in email, its
 * failure, and the passkey and Google options while available.
 */
export function SignInEmailStep({
  locale,
  form,
  onSubmit,
  emailRef,
  emailSubmitCount,
  ready,
  failure,
  googleEnabled,
  googleCallbackFailure,
  onClearGoogleCallbackFailure,
  onAlternativePendingChange,
  alternativePending,
  passkeysEnabled,
  privateEmail = false,
  purpose,
  returnTo,
  notice,
  noticeRegionMounted,
}: SignInEmailStepProps) {
  return (
    <AuthCard>
      <p className="text-xs font-semibold uppercase tracking-[0.2em] text-burned-orange">
        {m.accountSignInEyebrow({}, { locale })}
      </p>
      <h1 className="mt-3 text-3xl text-navy-blue">
        {{
          none: m.accountSignInTitle,
          reservation: m.accountSignInReservationTitle,
          assistant: m.customerAgentSignInTitle,
        }[purpose ?? "none"]({}, { locale })}
      </h1>
      <p className="mt-3 text-sm leading-6 text-navy-blue/68">
        {{
          none: m.accountSignInDescription,
          reservation: m.accountSignInReservationDescription,
          assistant: m.customerAgentSignInDescription,
        }[purpose ?? "none"]({}, { locale })}
      </p>
      <div id="account-sign-in-notice" role="status">
        {notice && noticeRegionMounted && (
          <p className="mt-6 rounded-xl border border-warning-border bg-warning-surface p-3 text-sm leading-6 text-warning-ink">
            {{
              "no-longer-waiting": m.accountSignInNoLongerWaitingNotice,
              "session-expired": m.accountSessionExpired,
            }[notice]({}, { locale })}
          </p>
        )}
      </div>
      <Form {...form}>
        <PageForm
          id="account-sign-in-form"
          className="mt-8 space-y-5"
          form={form}
          noValidate
          onSubmit={onSubmit}
        >
          <FormField
            control={form.control}
            name="email"
            render={({ field: { value, ...field } }) => (
              <FormItem className="space-y-2">
                <FormLabel htmlFor="account-sign-in-email">
                  {m.accountSignInEmailLabel({}, { locale })}
                </FormLabel>
                {/* The button joins the input's row once it fits beside it. */}
                <div className="flex flex-col gap-3 sm:flex-row">
                  <FormControl
                    aria-describedby={
                      notice ? "account-sign-in-notice" : undefined
                    }
                  >
                    <Input
                      className="min-w-0 sm:flex-1"
                      {...field}
                      value={privateEmail ? undefined : value}
                      ref={(element) => {
                        // A gift address belongs in the live field only, without a value attribute.
                        if (
                          privateEmail &&
                          element &&
                          element.value !== value
                        ) {
                          element.value = value;
                        }
                        field.ref(element);
                        emailRef(element);
                      }}
                      disabled={!ready}
                      id="account-sign-in-email"
                      type="email"
                      required
                      autoComplete={
                        passkeysEnabled ? "email webauthn" : "email"
                      }
                      placeholder={m.accountSignInEmailPlaceholder(
                        {},
                        { locale }
                      )}
                    />
                  </FormControl>
                  <SignInSubmitButton
                    locale={locale}
                    pending={form.formState.isSubmitting}
                    ready={ready && !alternativePending}
                  />
                </div>
                <DangerFormMessage />
              </FormItem>
            )}
          />
        </PageForm>
      </Form>
      <div
        aria-live="polite"
        className="mt-4 min-h-5 text-sm text-account-danger"
      >
        {failure && signInEmailFailureMessage(failure, locale)}
      </div>
      <SignInAlternativeMethods
        emailSubmitCount={emailSubmitCount}
        emailSubmitting={form.formState.isSubmitting}
        googleCallbackFailure={googleCallbackFailure}
        googleEnabled={googleEnabled}
        locale={locale}
        onClearGoogleCallbackFailure={onClearGoogleCallbackFailure}
        onPendingChange={onAlternativePendingChange}
        passkeysEnabled={passkeysEnabled}
        purpose={purpose}
        ready={ready}
        returnTo={returnTo}
      />
    </AuthCard>
  );
}

function SignInSubmitButton({
  loading,
  locale,
  pending,
  ready,
}: {
  readonly loading?: boolean;
  readonly locale: Locale;
  readonly pending: boolean;
  readonly ready: boolean;
}) {
  return (
    <Button
      loading={loading}
      id="account-sign-in-submit"
      className="sm:w-auto sm:shrink-0"
      fullWidth
      size="lg"
      type="submit"
      disabled={!ready}
      pending={pending}
    >
      {pending ? (
        <>
          <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          {m.accountSignInSubmitting({}, { locale })}
        </>
      ) : (
        m.accountSignInSubmit({}, { locale })
      )}
    </Button>
  );
}
