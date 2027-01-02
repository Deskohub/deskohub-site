"use client";

import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import type { AdministrationCampaignPurposeType } from "@deskohub/workspace-admin-api";
import { Loader2, RotateCw, Send } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { m } from "@/features/administration/i18n";
import { AdministrationAlert } from "@/features/administration/notice";
import type { Locale } from "@/features/i18n";
import { Button } from "@/shared/components/ui/button";
import { ConfirmationCodeInput } from "@/shared/components/ui/code-input";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/shared/components/ui/dialog";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/shared/components/ui/form";
import { useAllowNextUnload } from "@/shared/components/unsaved-changes-guard";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import type { CampaignId } from "../../campaign-identifiers";
import { useCampaignOperation } from "../use-campaign-operation";
import { describeCampaignLocales } from "./campaign-locale-names";
import { campaignSendingFailureCopy } from "./campaign-sending-failure";
import {
  type ConfirmationCodeFieldSchema,
  createConfirmationCodeFieldSchema,
} from "./contracts";

const emptyCodeField = { code: "" };

const sendFailureCopy = campaignSendingFailureCopy((locale) =>
  m.emailCampaignsSendConfirmFailed({}, { locale })
);

const basePreviewLoadFailureCopy = campaignSendingFailureCopy((locale) =>
  m.emailCampaignsSendConfirmLoadFailed({}, { locale })
);

const previewLoadFailureCopy = {
  ...basePreviewLoadFailureCopy,
  codes: {
    ...basePreviewLoadFailureCopy.codes,
    "recipient-resolution-unavailable": (locale: Locale) =>
      m.emailCampaignsSendConfirmLoadFailed({}, { locale }),
  },
};

const purposeLabels = {
  marketing: m.emailCampaignsComposerPurposeMarketing,
  operational: m.emailCampaignsComposerPurposeOperational,
} as const;

type PreviewSummary = {
  readonly campaignTitle: string | null;
  readonly campaignPurpose: AdministrationCampaignPurposeType | null;
  readonly audienceTitle: string | null;
  readonly locales: readonly Locale[];
  readonly count: number;
  readonly previewToken: string | null;
};

type SummaryState =
  | { readonly status: "loading" }
  | { readonly status: "no-audience" }
  | { readonly status: "loaded"; readonly value: PreviewSummary }
  | { readonly status: "error"; readonly message: string };

const initialSummaryState = (): SummaryState => ({ status: "loading" });

export function CampaignConfirmSendDialog({
  campaignId,
  onSent,
  unsavedChanges,
}: {
  readonly campaignId: CampaignId;
  readonly onSent?: () => void;
  readonly unsavedChanges: boolean;
}) {
  const router = useRouter();
  const locale = useRouteLocale();
  const allowNextUnload = useAllowNextUnload();
  const codeFieldSchema = useMemo(
    () => createConfirmationCodeFieldSchema(locale),
    [locale]
  );
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [recipientsChanged, setRecipientsChanged] = useState(false);
  const [summary, setSummary] = useState(initialSummaryState);
  const form = useForm<
    ConfirmationCodeFieldSchema["Encoded"],
    unknown,
    ConfirmationCodeFieldSchema["Type"]
  >({
    defaultValues: emptyCodeField,
    mode: "onSubmit",
    reValidateMode: "onChange",
    resolver: effectSchemaResolver(codeFieldSchema),
  });

  const loadRecipients = useCampaignOperation("previewCampaignRecipients", {
    failureCopy: previewLoadFailureCopy,
    onSuccess: (preview) => {
      if (!openRef.current) return;
      // Keep only summary metadata and opaque previewToken from the single server answer; never retain recipient addresses.
      setSummary({
        status: "loaded",
        value: {
          campaignTitle: preview.campaignTitle ?? null,
          campaignPurpose: preview.campaignPurpose ?? null,
          audienceTitle: preview.audienceTitle ?? null,
          locales: preview.locales ?? [],
          count: preview.totalRecipients ?? preview.recipients.length,
          previewToken: preview.previewToken ?? null,
        },
      });
    },
    onFailure: (message, failure) => {
      if (!openRef.current) return;
      if (
        failure?.code === "campaign-audience-missing" ||
        failure?.code === "audience-not-found"
      ) {
        setSummary({ status: "no-audience" });
        return;
      }
      setSummary({ status: "error", message });
    },
  });

  const loadFreshSummary = () => {
    setSummary(initialSummaryState());
    loadRecipients.execute({ campaignId });
  };

  const { execute, isExecuting } = useCampaignOperation("sendCampaign", {
    failureCopy: sendFailureCopy,
    onSuccess: () => {
      allowNextUnload();
      onSent?.();
      openRef.current = false;
      setOpen(false);
      router.refresh();
    },
    onFailure: (message, failure) => {
      if (failure?.code === "recipients-changed") {
        setRecipientsChanged(true);
        setError(null);
        loadFreshSummary();
        return;
      }
      setError(message);
    },
  });

  const loadError = summary.status === "error" ? summary.message : null;
  const isLoading = summary.status === "loading";
  const loadedSummary = summary.status === "loaded" ? summary.value : null;
  const previewToken = loadedSummary?.previewToken ?? null;
  const noAudience = summary.status === "no-audience";
  const locales = loadedSummary?.locales ?? [];
  const noLanguages = loadedSummary !== null && locales.length === 0;
  const zeroRecipients = loadedSummary !== null && loadedSummary.count === 0;

  const canSubmit =
    !unsavedChanges &&
    !isExecuting &&
    loadedSummary !== null &&
    loadedSummary.campaignTitle !== null &&
    loadedSummary.campaignPurpose !== null &&
    previewToken !== null &&
    !noAudience &&
    !noLanguages &&
    loadedSummary.count > 0;

  let submitLabel = m.emailCampaignsSendConfirmSubmit({}, { locale });
  if (isExecuting) {
    submitLabel = m.emailCampaignsSendConfirmSubmitting({}, { locale });
  } else if (
    loadedSummary !== null &&
    loadedSummary.campaignTitle !== null &&
    loadedSummary.campaignPurpose !== null &&
    previewToken !== null &&
    !noLanguages &&
    loadedSummary.count > 0
  ) {
    submitLabel = m.emailCampaignsSendConfirmSubmitWithCount(
      { count: loadedSummary.count },
      { locale }
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        openRef.current = nextOpen;
        setOpen(nextOpen);
        setError(null);
        setRecipientsChanged(false);
        form.reset(emptyCodeField);
        if (nextOpen) {
          loadFreshSummary();
        }
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" type="button" wrap>
          <Send aria-hidden className="size-4 shrink-0" />
          {m.emailCampaignsSendConfirmSubmit({}, { locale })}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-lg" locale={locale}>
        <DialogHeader>
          <DialogTitle>
            {m.emailCampaignsSendConfirmTitle({}, { locale })}
          </DialogTitle>
          <DialogDescription>
            {m.emailCampaignsSendConfirmDescription({}, { locale })}
          </DialogDescription>
        </DialogHeader>
        {recipientsChanged && (
          <AdministrationAlert className="mt-4" role="alert" status="warning">
            {m.emailCampaignsSendConfirmRecipientsChanged({}, { locale })}
          </AdministrationAlert>
        )}
        <SendConfirmSummary
          isLoading={isLoading}
          loadError={loadError}
          locale={locale}
          onRetry={loadFreshSummary}
          summary={loadedSummary}
        />
        {unsavedChanges && (
          <AdministrationAlert className="mt-4" status="warning">
            {m.emailCampaignsSendConfirmUnsavedChanges({}, { locale })}
          </AdministrationAlert>
        )}
        {noAudience && (
          <AdministrationAlert className="mt-4" status="warning">
            {m.emailCampaignsSendConfirmNoAudience({}, { locale })}
          </AdministrationAlert>
        )}
        {noLanguages && (
          <AdministrationAlert className="mt-4" status="warning">
            {m.emailCampaignsSendConfirmNoLanguages({}, { locale })}
          </AdministrationAlert>
        )}
        {zeroRecipients && (
          <AdministrationAlert className="mt-4" status="warning">
            {m.emailCampaignsSendConfirmZeroRecipients({}, { locale })}
          </AdministrationAlert>
        )}
        <Form {...form}>
          <form
            className="mt-5"
            noValidate
            onSubmit={(event) => {
              if (!canSubmit) {
                event.preventDefault();
                return;
              }
              void form.handleSubmit(({ code }) => {
                setError(null);
                setRecipientsChanged(false);
                execute({
                  campaignId,
                  confirmationCode: code,
                  ...(previewToken !== null && {
                    confirmedPreviewToken: previewToken,
                  }),
                });
              })(event);
            }}
          >
            <FormField
              control={form.control}
              name="code"
              render={({ field: { onChange, ...field }, fieldState }) => (
                <FormItem>
                  <FormLabel>
                    {m.emailCampaignsSendConfirmCodeLabel({}, { locale })}
                  </FormLabel>
                  <FormControl>
                    <ConfirmationCodeInput
                      {...field}
                      autoCapitalize="characters"
                      autoComplete="one-time-code"
                      disabled={!canSubmit}
                      maxLength={12}
                      onInput={onChange}
                      placeholder="ABCD-EFGH"
                      spellCheck={false}
                      variant={fieldState.error ? "error" : "default"}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <div role="alert">
              {error && (
                <p className="mt-3 rounded-xl bg-burned-orange/10 px-4 py-3 text-sm font-semibold text-burned-orange-ink">
                  {error}
                </p>
              )}
            </div>
            <p className="mt-4 text-sm text-navy-blue/70">
              {m.emailCampaignsSendConfirmIrreversible({}, { locale })}
            </p>
            <DialogFooter>
              <DialogClose asChild>
                <Button
                  disabled={isExecuting}
                  type="button"
                  variant="secondary"
                  wrap
                >
                  {m.emailCampaignsSendConfirmCancel({}, { locale })}
                </Button>
              </DialogClose>
              <Button disabled={!canSubmit} type="submit" wrap>
                {submitLabel}
              </Button>
            </DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

function SendConfirmSummary({
  isLoading,
  loadError,
  locale,
  onRetry,
  summary,
}: {
  readonly isLoading: boolean;
  readonly loadError: string | null;
  readonly locale: Locale;
  readonly onRetry: () => void;
  readonly summary: PreviewSummary | null;
}) {
  if (isLoading) {
    return (
      <div
        aria-busy="true"
        className="mt-5 flex items-center gap-2 rounded-xl border border-navy-blue/10 bg-navy-blue/[0.03] px-4 py-3 text-navy-blue/70 text-sm"
        role="status"
      >
        <Loader2 aria-hidden className="size-4 shrink-0 animate-spin" />
        <span className="min-w-0 break-words">
          {m.emailCampaignsSendConfirmLoading({}, { locale })}
        </span>
      </div>
    );
  }

  if (loadError !== null) {
    return (
      <AdministrationAlert className="mt-5" role="alert" status="error">
        <p className="min-w-0 break-words">{loadError}</p>
        <Button
          className="mt-3"
          onClick={onRetry}
          size="sm"
          type="button"
          variant="secondary"
          wrap
        >
          <RotateCw aria-hidden className="size-4 shrink-0" />
          {m.emailCampaignsRecipientPreviewTryAgain({}, { locale })}
        </Button>
      </AdministrationAlert>
    );
  }

  if (summary === null) return null;

  const none = m.emailCampaignsSendConfirmSummaryNone({}, { locale });
  return (
    <dl className="mt-5 grid grid-cols-1 gap-x-4 gap-y-0.5 rounded-xl border border-navy-blue/10 bg-navy-blue/[0.03] px-4 py-3 text-sm sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-y-2">
      <dt className="text-navy-blue/60">
        {m.emailCampaignsSendConfirmSummaryCampaign({}, { locale })}
      </dt>
      <dd className="mb-1.5 min-w-0 break-words font-semibold text-navy-blue sm:mb-0">
        {summary.campaignTitle ?? none}
      </dd>
      <dt className="text-navy-blue/60">
        {m.emailCampaignsSendConfirmSummaryPurpose({}, { locale })}
      </dt>
      <dd className="mb-1.5 min-w-0 break-words text-navy-blue sm:mb-0">
        {summary.campaignPurpose !== null
          ? purposeLabels[summary.campaignPurpose]({}, { locale })
          : none}
      </dd>
      <dt className="text-navy-blue/60">
        {m.emailCampaignsSendConfirmSummaryAudience({}, { locale })}
      </dt>
      <dd className="mb-1.5 min-w-0 break-words text-navy-blue sm:mb-0">
        {summary.audienceTitle ?? none}
      </dd>
      <dt className="text-navy-blue/60">
        {m.emailCampaignsSendConfirmSummaryLanguages({}, { locale })}
      </dt>
      <dd className="mb-1.5 min-w-0 break-words text-navy-blue sm:mb-0">
        {summary.locales.length > 0
          ? describeCampaignLocales(summary.locales)
          : none}
      </dd>
      <dt className="text-navy-blue/60">
        {m.emailCampaignsSendConfirmSummaryRecipients({}, { locale })}
      </dt>
      <dd className="min-w-0 font-semibold text-navy-blue">
        {m.emailCampaignsSendConfirmRecipientCount(
          { count: summary.count },
          { locale }
        )}
      </dd>
    </dl>
  );
}
