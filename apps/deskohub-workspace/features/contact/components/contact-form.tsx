"use client";

import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import { Send } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useStateAction } from "next-safe-action/stateful-hooks";
import type { FormEvent } from "react";
import {
  Suspense,
  useActionState,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type FieldErrors,
  type UseFormRegister,
  type UseFormRegisterReturn,
  type UseFormReturn,
  useForm,
} from "react-hook-form";
import type { ContactFormState } from "@/features/contact/actions/contact";
import { submitContactForm } from "@/features/contact/actions/submit-contact";
import {
  type ContactFormValues,
  contactDefaultValues,
  createContactSchema,
} from "@/features/contact/schemas/contact";
import { type Locale, m } from "@/features/i18n";
import { PageForm } from "@/shared/components/page-form";
import { Button } from "@/shared/components/ui/button";
import { Input } from "@/shared/components/ui/input";
import { PanelCard } from "@/shared/components/ui/panel-card";
import { Textarea } from "@/shared/components/ui/textarea";
import { cn } from "@/shared/utils";
import {
  hasContactActionOutcome,
  resolveContactFormState,
} from "./contact-form-state";
import { readContactPrefill } from "./contact-page-link";

export type ContactFormClientProps = {
  readonly locale: Locale;
  readonly initialValues?: ContactFormInitialValues;
  readonly submitAction: typeof submitContactForm;
};

export type ContactFormInitialValues = Partial<ContactFormValues>;

export function ContactForm({
  initialValues,
  locale,
}: {
  readonly initialValues?: ContactFormInitialValues;
  readonly locale: Locale;
}) {
  return (
    <ContactFormClient
      initialValues={initialValues}
      locale={locale}
      submitAction={submitContactForm}
    />
  );
}

const contactFieldNames = ["name", "email", "phone", "message"] as const;

const haveSameContactValues = (
  left: ContactFormInitialValues | undefined,
  right: ContactFormInitialValues | undefined
) =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.name === right.name &&
    left.email === right.email &&
    left.phone === right.phone &&
    left.message === right.message);

const getContactFormValues = (
  values?: ContactFormInitialValues
): ContactFormValues => ({
  name: values?.name ?? contactDefaultValues.name,
  email: values?.email ?? contactDefaultValues.email,
  phone: values?.phone ?? contactDefaultValues.phone,
  message: values?.message ?? contactDefaultValues.message,
});

export function ContactFormClient({
  initialValues,
  locale,
  submitAction,
}: ContactFormClientProps) {
  const [queryInitialValues, setQueryInitialValues] =
    useState<ContactFormInitialValues>();
  const syncQueryInitialValues = useCallback(
    (values: ContactFormInitialValues | undefined) => {
      setQueryInitialValues((current) =>
        haveSameContactValues(current, values) ? current : values
      );
    },
    []
  );
  const formMethodsRef = useRef<UseFormReturn<ContactFormValues> | undefined>(
    undefined
  );
  const action = useStateAction(submitAction, {
    onSuccess: ({ data }) => {
      if (data.status === "success") {
        formMethodsRef.current?.reset(contactDefaultValues, {
          keepFieldsRef: true,
        });
      } else if (data.status === "error" && data.values) {
        formMethodsRef.current?.reset(data.values, { keepFieldsRef: true });
      }
    },
  });
  const [nativeResult, nativeFormAction] = useActionState(submitAction, {});
  const previousNativeResult = useRef(nativeResult);
  const hydratedHasOutcome = hasContactActionOutcome(action.result);
  const state: ContactFormState = resolveContactFormState(
    action.result,
    nativeResult,
    m.contactEmailSendError({}, { locale })
  );
  let fieldValues = initialValues;
  if (state.status === "error") {
    fieldValues = state.values ?? fieldValues;
  } else if (state.status === "success") {
    fieldValues = undefined;
  }

  // RHF caches defaultValues; synchronize only a new native result after mount.
  useLayoutEffect(() => {
    if (hydratedHasOutcome || previousNativeResult.current === nativeResult)
      return;
    previousNativeResult.current = nativeResult;

    if (nativeResult.data?.status === "success") {
      formMethodsRef.current?.reset(contactDefaultValues, {
        keepFieldsRef: true,
      });
    } else if (
      nativeResult.data?.status === "error" &&
      nativeResult.data.values
    ) {
      formMethodsRef.current?.reset(nativeResult.data.values, {
        keepFieldsRef: true,
      });
    }
  }, [hydratedHasOutcome, nativeResult]);

  return (
    <PanelCard id="contact-form" padding="none" size="frosted">
      <div className="pointer-events-none absolute inset-x-8 top-0 h-px bg-linear-to-r from-transparent via-sunset-yellow/70 to-transparent" />
      <div className="space-y-1.5 p-6">
        <h2 className="text-3xl text-navy-blue sm:text-site-section-title">
          {m.contactFormTitle({}, { locale })}
        </h2>
      </div>

      <div className="p-6 pt-0">
        {!initialValues && (
          <Suspense fallback={null}>
            <ContactQueryInitialValuesSync onChange={syncQueryInitialValues} />
          </Suspense>
        )}

        <ContactFormBody
          actionIsExecuting={action.isExecuting}
          defaultValues={fieldValues}
          execute={action.execute}
          formMethodsRef={formMethodsRef}
          locale={locale}
          nativeFormAction={nativeFormAction}
          prefill={
            hydratedHasOutcome || state.status !== "idle"
              ? undefined
              : queryInitialValues
          }
          state={state}
        />
      </div>
    </PanelCard>
  );
}

function ContactFormBody({
  actionIsExecuting,
  defaultValues,
  execute,
  formMethodsRef,
  locale,
  nativeFormAction,
  prefill,
  state,
}: {
  readonly actionIsExecuting: boolean;
  readonly defaultValues?: ContactFormInitialValues;
  readonly execute: (formData: FormData) => void;
  readonly formMethodsRef: {
    current: UseFormReturn<ContactFormValues> | undefined;
  };
  readonly locale: Locale;
  readonly nativeFormAction: (formData: FormData) => void;
  /** What the page's address asks to fill in, known only after hydration. */
  readonly prefill?: ContactFormInitialValues;
  readonly state: ContactFormState;
}) {
  const resolver = effectSchemaResolver(createContactSchema(locale));
  const form = useForm<ContactFormValues>({
    defaultValues: getContactFormValues(defaultValues),
    resolver,
  });
  const { formState, register } = form;
  const formRef = useRef<HTMLFormElement>(null);

  useLayoutEffect(() => {
    formMethodsRef.current = form;
    if (formState.isReady) {
      formRef.current?.setAttribute("data-rhf-ready", "true");
    }
  }, [form, formMethodsRef, formState.isReady]);

  // Each prefill replaces only what the one before it filled in.
  const filled = useRef(getContactFormValues(defaultValues));
  useEffect(() => {
    const next = getContactFormValues(prefill ?? defaultValues);
    for (const name of contactFieldNames) {
      const current = form.getValues(name);
      const isTouched =
        current !== filled.current[name] ||
        (document.activeElement?.getAttribute("name") === name &&
          formRef.current?.contains(document.activeElement));
      if (!isTouched && current !== next[name]) form.setValue(name, next[name]);
    }
    filled.current = next;
  }, [defaultValues, form, prefill]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    const formData = new FormData(event.currentTarget);
    void form.handleSubmit(() => execute(formData))(event);
  };

  const pending = formState.isSubmitting || actionIsExecuting;
  const hasClientValidationError =
    formState.isSubmitted && !formState.isSubmitSuccessful;
  const resultMessage = hasClientValidationError
    ? m.contactValidationReviewMessage({}, { locale })
    : state.message;

  return (
    <PageForm
      form={form}
      action={nativeFormAction}
      className="space-y-5"
      noValidate
      onSubmit={handleSubmit}
      ref={formRef}
    >
      <input type="hidden" name="locale" value={locale} />
      <ContactFormFields
        clientErrors={formState.errors}
        defaultValues={defaultValues}
        locale={locale}
        register={register}
        serverErrors={state.fieldErrors}
      />

      <div className="space-y-3 pt-2">
        <SubmitButton locale={locale} pending={pending} />

        <p className="text-sm leading-6 text-navy-blue/62">
          {m.contactPrivacyNoteBefore({}, { locale })}{" "}
          <Link
            href={`/${locale}/privacy-policy`}
            prefetch={false}
            target="_blank"
            rel="noreferrer"
            className="font-semibold text-burned-orange underline underline-offset-4 transition-colors hover:text-burned-orange-ink"
          >
            {m.contactPrivacyNoteLinkLabel({}, { locale })}
          </Link>{" "}
          {m.contactPrivacyNoteAfter({}, { locale })}
        </p>

        <ContactFormResultMessage
          isSuccess={!hasClientValidationError && state.status === "success"}
          message={pending ? undefined : resultMessage}
        />
      </div>
    </PageForm>
  );
}

type ContactFieldErrors = {
  readonly clientErrors: FieldErrors<ContactFormValues>;
  readonly serverErrors: ContactFormState["fieldErrors"];
};

/** A field's client validation error first, then the server's. */
const getContactFieldError = (
  { clientErrors, serverErrors }: ContactFieldErrors,
  name: keyof ContactFormValues
) => clientErrors[name]?.message ?? serverErrors?.[name];

function ContactFormFields({
  defaultValues = {},
  locale,
  register,
  ...errors
}: ContactFieldErrors & {
  readonly defaultValues?: ContactFormInitialValues;
  readonly locale: Locale;
  readonly register: UseFormRegister<ContactFormValues>;
}) {
  return (
    <div className="space-y-5">
      <div className="grid gap-5 md:grid-cols-2">
        <Field
          name="name"
          registration={register("name")}
          label={m.contactNameLabel({}, { locale })}
          placeholder={m.contactNamePlaceholder({}, { locale })}
          defaultValue={defaultValues.name}
          error={getContactFieldError(errors, "name")}
          autoComplete="name"
          maxLength={100}
          minLength={2}
          required
        />
        <Field
          name="phone"
          registration={register("phone")}
          label={m.contactPhoneLabel({}, { locale })}
          placeholder={m.contactPhonePlaceholder({}, { locale })}
          defaultValue={defaultValues.phone}
          error={getContactFieldError(errors, "phone")}
          autoComplete="tel"
          maxLength={20}
          type="tel"
        />
      </div>

      <Field
        name="email"
        registration={register("email")}
        type="email"
        label={m.contactEmailLabel({}, { locale })}
        placeholder={m.contactEmailPlaceholder({}, { locale })}
        defaultValue={defaultValues.email}
        error={getContactFieldError(errors, "email")}
        autoComplete="email"
        maxLength={255}
        required
      />

      <Field
        name="message"
        registration={register("message")}
        label={m.contactMessageLabel({}, { locale })}
        placeholder={m.contactMessagePlaceholder({}, { locale })}
        defaultValue={defaultValues.message}
        error={getContactFieldError(errors, "message")}
        multiline
        maxLength={1000}
        minLength={10}
        required
      />
    </div>
  );
}

function ContactFormResultMessage({
  isSuccess,
  message,
}: {
  readonly isSuccess: boolean;
  readonly message: string | undefined;
}) {
  return (
    !!message && (
      <p
        aria-live="polite"
        className={cn(
          "rounded-2xl border px-4 py-3 text-sm leading-6",
          isSuccess
            ? "border-aquamarine-green/30 bg-aquamarine-green/10 text-aquamarine-ink"
            : "border-burned-orange/20 bg-burned-orange/8 text-burned-orange-ink"
        )}
      >
        {message}
      </p>
    )
  );
}

function ContactQueryInitialValuesSync({
  onChange,
}: {
  readonly onChange: (values: ContactFormInitialValues | undefined) => void;
}) {
  const searchParams = useSearchParams();
  const queryString = searchParams.toString();

  useEffect(() => {
    onChange(readContactPrefill(new URLSearchParams(queryString)));
  }, [onChange, queryString]);

  return null;
}

type FieldProps = {
  name: keyof ContactFormValues;
  registration: UseFormRegisterReturn;
  label: string;
  placeholder: string;
  error?: string;
  defaultValue?: string;
  type?: string;
  autoComplete?: string;
  maxLength?: number;
  minLength?: number;
  multiline?: boolean;
  required?: boolean;
};

function Field({
  name,
  registration,
  label,
  placeholder,
  error,
  defaultValue,
  type = "text",
  autoComplete,
  maxLength,
  minLength,
  multiline = false,
  required = false,
}: FieldProps) {
  const inputId = `contact-${name}`;

  return (
    <div className="space-y-2">
      <label
        htmlFor={inputId}
        className={cn(
          "font-semibold text-navy-blue/72 text-sm uppercase leading-none tracking-[0.14em]",
          required && "after:content-['_*']"
        )}
      >
        {label}
      </label>
      {multiline ? (
        <Textarea
          {...registration}
          id={inputId}
          rows={7}
          placeholder={placeholder}
          defaultValue={defaultValue}
          className="min-h-40"
          variant={error ? "error" : "default"}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${name}-error` : undefined}
          maxLength={maxLength}
          minLength={minLength}
          required={required}
        />
      ) : (
        <Input
          {...registration}
          id={inputId}
          type={type}
          autoComplete={autoComplete}
          placeholder={placeholder}
          defaultValue={defaultValue}
          variant={error ? "error" : "default"}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? `${name}-error` : undefined}
          maxLength={maxLength}
          minLength={minLength}
          required={required}
        />
      )}
      {!!error && (
        <span
          id={`${name}-error`}
          role="alert"
          className="text-sm text-burned-orange"
        >
          {error}
        </span>
      )}
    </div>
  );
}

function SubmitButton({
  loading,
  locale,
  pending,
}: Pick<ContactFormClientProps, "locale"> & { pending: boolean } & {
  readonly loading?: boolean;
}) {
  return (
    <Button
      loading={loading}
      type="submit"
      size="xl"
      caps
      fullWidth
      pending={pending}
    >
      {pending ? (
        m.contactSubmitPending({}, { locale })
      ) : (
        <>
          <Send className="size-4" />
          {m.contactSubmitButton({}, { locale })}
        </>
      )}
    </Button>
  );
}
