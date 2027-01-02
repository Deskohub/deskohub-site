"use client";

import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import { Schema } from "effect";
import { AlertTriangle } from "lucide-react";
import { type FormEvent, useEffect, useRef } from "react";
import { useForm } from "react-hook-form";
import { applyDiscountCodeForm } from "@/features/checkout/actions/apply-discount-code";
import { clearDiscountCodeForm } from "@/features/checkout/actions/clear-discount-code";
import {
  type DiscountCodeRejection,
  getDiscountCodeRejectionMessage,
} from "@/features/checkout/discount-code-rejection";
import { formatDiscountAdjustment } from "@/features/checkout/format-discount-adjustment";
import type { DiscountAdjustment } from "@/features/discounts/contracts";
import { type Locale, m } from "@/features/i18n";
import { formatReferralInvitationDiscount } from "@/features/referrals/client";
import { PageForm } from "@/shared/components/page-form";
import { Label } from "@/shared/components/ui/label";
import { ShapedInput } from "@/shared/components/ui/shaped-input";
import { CheckoutDiscountCodeRemoveButton } from "./checkout-discount-code-remove-button";
import { CheckoutDiscountCodeSubmitButton } from "./checkout-discount-code-submit-button";
import { DiscountRejectionAnalytics } from "./discount-rejection-analytics";

const checkoutDiscountCodeFormSchema = Schema.Struct({
  submittedCode: Schema.String,
});

type CheckoutDiscountCodeFormValues =
  typeof checkoutDiscountCodeFormSchema.Type;

type CheckoutDiscountCodeFormProps = {
  readonly appliedAdjustment?: DiscountAdjustment;
  readonly defaultCode?: string;
  readonly enabled: boolean;
  readonly locale: Locale;
  readonly payStateToken: string;
  readonly referralApplied?: boolean;
  readonly rejection?: DiscountCodeRejection;
  readonly rejectionId?: string;
};

export function CheckoutDiscountCodeForm({
  appliedAdjustment,
  defaultCode,
  enabled,
  locale,
  payStateToken,
  referralApplied = false,
  rejection,
  rejectionId,
}: CheckoutDiscountCodeFormProps) {
  const referralAppliedFeedback = referralApplied ? (
    <output
      className="block rounded-2xl border border-aquamarine-green/40 bg-aquamarine-green/12 px-4 py-3 text-sm font-semibold text-aquamarine-ink ring-1 ring-aquamarine-green/10"
      data-checkout-referral-applied
    >
      {m.checkoutReferralDiscountApplied(
        { discount: formatReferralInvitationDiscount(locale) },
        { locale }
      )}
    </output>
  ) : null;

  const form = useForm<CheckoutDiscountCodeFormValues>({
    defaultValues: { submittedCode: defaultCode ?? "" },
    mode: "onSubmit",
    resolver: effectSchemaResolver(checkoutDiscountCodeFormSchema),
  });
  const { isSubmitting } = form.formState;
  // Set before the pending state renders, so a second Enter sends nothing.
  const isSending = useRef(false);
  const previousPayState = useRef({ defaultCode, payStateToken });

  useEffect(() => {
    const previous = previousPayState.current;
    if (
      previous.defaultCode === defaultCode &&
      previous.payStateToken === payStateToken
    ) {
      return;
    }
    previousPayState.current = { defaultCode, payStateToken };
    form.reset({ submittedCode: defaultCode ?? "" }, { keepFieldsRef: true });
  }, [defaultCode, form, payStateToken]);

  if (appliedAdjustment) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-2xl border border-aquamarine-green/40 bg-aquamarine-green/12 px-4 py-3 text-sm font-semibold text-aquamarine-ink ring-1 ring-aquamarine-green/10">
        <output>
          {m.checkoutDiscountCodeApplied(
            {
              discount: formatDiscountAdjustment(appliedAdjustment, locale),
            },
            { locale }
          )}
        </output>
        <PageForm
          action={clearDiscountCodeForm.bind(null, locale, payStateToken)}
          data-checkout-discount-code-remove
        >
          <CheckoutDiscountCodeRemoveButton locale={locale} />
        </PageForm>
        {rejection && (
          <div className="basis-full">
            <DiscountCodeRejectionMessage
              locale={locale}
              rejection={rejection}
              rejectionId={rejectionId}
            />
          </div>
        )}
      </div>
    );
  }

  if (!enabled) return referralAppliedFeedback;

  const errorId = rejection ? "checkout-discount-code-error" : undefined;
  const action = applyDiscountCodeForm.bind(null, locale, payStateToken);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSending.current) return;
    isSending.current = true;
    const formData = new FormData(event.currentTarget);
    try {
      await form.handleSubmit(async () => action(formData))(event);
    } finally {
      isSending.current = false;
    }
  };

  return (
    <>
      {referralAppliedFeedback}
      <PageForm
        className="space-y-3"
        form={form}
        id="checkout-discount-code-form"
        noValidate
        onSubmit={submit}
      >
        <Label htmlFor="checkout-discount-code">
          {m.checkoutDiscountCodeLabel({}, { locale })}
        </Label>
        <div className="flex flex-col gap-3 sm:flex-row">
          <ShapedInput
            {...form.register("submittedCode")}
            defaultValue={defaultCode ?? ""}
            id="checkout-discount-code"
            aria-describedby={errorId}
            aria-invalid={isCodeUnjudged(rejection) ? undefined : true}
            autoCapitalize="characters"
            autoComplete="off"
            lettercase="upper"
            shape="pill"
            data-ph-mask
            placeholder={m.checkoutDiscountCodePlaceholder({}, { locale })}
            spellCheck={false}
          />
          <CheckoutDiscountCodeSubmitButton
            locale={locale}
            pending={isSubmitting}
          />
        </div>
        {rejection && (
          <DiscountCodeRejectionMessage
            locale={locale}
            rejection={rejection}
            rejectionId={rejectionId}
          />
        )}
      </PageForm>
    </>
  );
}

/** Whether nothing said the typed code is wrong, so it can be sent again. */
const isCodeUnjudged = (rejection: DiscountCodeRejection | undefined) =>
  rejection === undefined ||
  rejection === "not-checked" ||
  rejection === "payment-in-progress";

/** The field error for a code change the server refused. */
function DiscountCodeRejectionMessage({
  locale,
  rejection,
  rejectionId,
}: {
  readonly locale: Locale;
  readonly rejection: DiscountCodeRejection;
  readonly rejectionId?: string;
}) {
  return (
    <>
      <DiscountRejectionAnalytics key={rejectionId} />
      <p
        className="flex items-start gap-2 rounded-2xl border border-burned-orange/20 bg-burned-orange/8 px-4 py-3 text-sm leading-6 text-burned-orange-ink"
        id="checkout-discount-code-error"
        role="alert"
      >
        <AlertTriangle
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-burned-orange"
        />
        <span className="min-w-0">
          {getDiscountCodeRejectionMessage(rejection, locale)}
        </span>
      </p>
    </>
  );
}
