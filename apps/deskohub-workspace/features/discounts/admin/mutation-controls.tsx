"use client";

import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import { Option, type Schema } from "effect";
import { Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactNode, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  type DefaultValues,
  type FieldValues,
  useForm,
  useFormState,
  useWatch,
} from "react-hook-form";
import { m } from "@/features/administration/i18n";
import { AdministrationAlert } from "@/features/administration/notice";
import { useAdminUnsavedChanges } from "@/features/administration/use-admin-unsaved-changes";
import { PageForm } from "@/shared/components/page-form";
import { Button } from "@/shared/components/ui/button";
import { Form } from "@/shared/components/ui/form";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { cn } from "@/shared/utils";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import { mutateDiscountAdmin } from "./actions";
import type {
  DiscountAdminMutation,
  DiscountAdminMutationRequest,
} from "./contracts";
import {
  type MutationFormFeedback,
  reconcileMutationFormFeedback,
} from "./mutation-form-feedback";

/**
 * The form behind every discount, code, voucher and customer edit. Its save
 * message stays until the operator changes a value or submits again.
 */
export function MutationForm<Input extends FieldValues, Values = Input>({
  buildMutation,
  children,
  compact = false,
  defaultValues,
  deleteControl,
  resetOnSuccessTo = "initial",
  requireDirty = false,
  schema,
  submitIcon,
  submitLabel,
  onSuccess,
}: {
  /** None when the values cannot form a mutation the action would accept. */
  readonly buildMutation: (
    values: Values
  ) => Option.Option<DiscountAdminMutationRequest>;
  readonly children: ReactNode;
  readonly defaultValues: DefaultValues<Input>;
  /**
   * Edit forms rebase onto the submitted values so a follow-up edit submits
   * the saved state plus the new change; create forms clear back to defaults.
   */
  readonly resetOnSuccessTo?: "initial" | "submitted";
  readonly requireDirty?: boolean;
  readonly schema: Schema.Codec<Values, Input>;
  readonly submitIcon?: ReactNode;
  readonly submitLabel: string;
  readonly onSuccess?: (message: string) => void;
} & (
  | { readonly compact?: false; readonly deleteControl?: ReactNode }
  | {
      /**
       * Fits a one-field form into a narrow card, without the ruled footer
       * that holds a delete control.
       */
      readonly compact: true;
      readonly deleteControl?: never;
    }
)) {
  const router = useRouter();
  const locale = useRouteLocale();
  const [feedback, setFeedback] = useState<MutationFormFeedback<Input> | null>(
    null
  );
  const form = useForm<Input, unknown, Values>({
    defaultValues,
    mode: "onSubmit",
    reValidateMode: "onChange",
    resolver: effectSchemaResolver(schema),
  });
  const formRef = useRef<HTMLFormElement>(null);
  const { isDirty } = useFormState({ control: form.control });
  useAdminUnsavedChanges({
    dirty: isDirty,
    formRef,
    onDiscard: () => {
      form.reset();
      setFeedback(null);
      submittedValuesRef.current = null;
    },
  });
  // `compute` makes useWatch deep-compare the values, so the snapshot keeps
  // its identity until a field value actually changes.
  const formValues = useWatch({
    control: form.control,
    compute: (values) => values,
  });
  const reconciledFeedback = reconcileMutationFormFeedback(
    feedback,
    formValues
  );
  if (reconciledFeedback !== feedback) setFeedback(reconciledFeedback);
  // Snapshot taken at submit entry so the success reset cannot absorb values
  // edited while the request is in flight.
  const submittedValuesRef = useRef<Input | null>(null);
  const recordSubmittedValues = (values: Input) => {
    submittedValuesRef.current = values;
  };

  const checkFormMessage = () => m.discountsSaveFailedCheckForm({}, { locale });
  const { execute, isExecuting } = useWorkspaceAction(mutateDiscountAdmin, {
    onSuccess: ({ data }) => {
      if (!data) return;
      const message = data.createdDiscountId
        ? m.discountsCreatedDiscountNotice(
            { notice: data.notice, calendarId: data.createdDiscountId },
            { locale }
          )
        : data.notice;
      // Flush the reset synchronously so any same-document navigation triggered
      // by `onSuccess` (such as `router.back()`) sees the saved form as clean
      // without needing an unload waiver.
      flushSync(() => {
        // Clear native draft controls (such as date-time inputs) when a create
        // form resets back to defaults; edit forms keep in-flight edits.
        if (resetOnSuccessTo === "initial") formRef.current?.reset();
        // Rebase the defaults onto the submitted snapshot while retaining every
        // current value, so dirty state recomputes against the snapshot and an
        // in-flight edit that reverted a field to its original value survives.
        form.reset(
          resetOnSuccessTo === "submitted"
            ? (submittedValuesRef.current ?? undefined)
            : undefined,
          resetOnSuccessTo === "submitted" ? { keepValues: true } : undefined
        );
        if (!onSuccess) setFeedback({ kind: "success", message });
      });
      if (onSuccess) onSuccess(message);
      router.refresh();
    },
    onError: ({ error }) => {
      setFeedback({
        kind: "error",
        message: error.serverError ?? checkFormMessage(),
      });
    },
    onTransportError: () => {
      setFeedback({
        kind: "error",
        message: m.discountsSaveFailedRetry({}, { locale }),
      });
    },
  });

  const disabled = isExecuting || (requireDirty && !isDirty);

  return (
    <Form {...form}>
      <PageForm
        waitsUntilReady
        ref={formRef}
        className={cn(compact && "grid gap-3")}
        inert={resetOnSuccessTo === "initial" && isExecuting}
        noValidate
        onSubmit={(event) => {
          // Before validation, so a refused submit clears the message too.
          setFeedback(null);
          // Bound at event time so the submitted-values ref is only written
          // outside render.
          void form.handleSubmit((values) => {
            Option.match(buildMutation(values), {
              onNone: () =>
                setFeedback({ kind: "error", message: checkFormMessage() }),
              onSome: (mutation) => {
                recordSubmittedValues(form.getValues());
                execute(mutation);
              },
            });
          })(event);
        }}
      >
        {children}
        {feedback && (
          <AdministrationAlert
            className={cn("font-semibold", !compact && "mt-5")}
            role={feedback.kind === "error" ? "alert" : "status"}
            status={feedback.kind}
          >
            {feedback.message}
          </AdministrationAlert>
        )}
        <div
          className={cn(
            "flex items-center justify-between",
            !compact && "mt-6 border-t border-navy-blue/10 pt-5"
          )}
        >
          {!compact && <div>{deleteControl}</div>}
          <Button
            disabled={disabled}
            tone={isDirty ? "burned-orange-ink" : "burned-orange"}
            type="submit"
          >
            {submitIcon}
            {isExecuting ? m.discountsSaving({}, { locale }) : submitLabel}
          </Button>
        </div>
      </PageForm>
    </Form>
  );
}

const confirmedMutationPurposes = {
  save: {
    icon: undefined,
    tone: "navy-blue",
    pending: m.discountsSaving,
    failed: m.discountsSaveFailed,
    transportFailed: m.discountsSaveFailedRetry,
  },
  delete: {
    icon: <Trash2 aria-hidden className="size-4" />,
    tone: "burned-orange-ink",
    pending: m.discountsDeleting,
    failed: m.discountsDeleteFailed,
    transportFailed: m.discountsDeleteFailedRetry,
  },
} as const;

/** Runs one mutation after the operator confirms it in the browser's prompt. */
export function ConfirmedMutationButton({
  children,
  confirmation,
  label,
  mutation,
  onSuccess,
  purpose = "save",
  size = "sm",
}: {
  /** The visible text; an icon-only button leaves it out and sets `label`. */
  readonly children?: ReactNode;
  readonly confirmation: string;
  /** Accessible name, when the visible text doesn't name the item. */
  readonly label?: string;
  readonly mutation: DiscountAdminMutation;
  readonly onSuccess?: () => void;
  /** Picks the icon, the tone, and the pending and failure messages. */
  readonly purpose?: keyof typeof confirmedMutationPurposes;
  readonly size?: "default" | "icon" | "sm";
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  const { failed, icon, pending, tone, transportFailed } =
    confirmedMutationPurposes[purpose];
  const [error, setError] = useState<string | null>(null);
  const { execute, isExecuting } = useWorkspaceAction(mutateDiscountAdmin, {
    onSuccess: ({ data }) => {
      if (!data) return;
      onSuccess?.();
      router.refresh();
    },
    onError: ({ error: actionError }) =>
      setError(actionError.serverError ?? failed({}, { locale })),
    onTransportError: () => setError(transportFailed({}, { locale })),
  });

  return (
    <>
      <Button
        aria-label={label}
        disabled={isExecuting}
        onClick={() => {
          setError(null);
          if (globalThis.confirm(confirmation)) execute(mutation);
        }}
        size={size}
        tone={tone}
        type="button"
        variant="secondary"
      >
        {icon}
        {children && (isExecuting ? pending({}, { locale }) : children)}
      </Button>
      {error && (
        <AdministrationAlert className="mt-3" role="alert" status="error">
          {error}
        </AdministrationAlert>
      )}
    </>
  );
}
