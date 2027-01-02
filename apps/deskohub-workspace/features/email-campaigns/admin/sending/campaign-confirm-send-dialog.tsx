"use client";

import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import type { AdministrationCampaignDetailType } from "@deskohub/workspace-admin-api";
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

type CampaignSlot =
  | { readonly status: "loading" }
  | {
      readonly status: "loaded";
      readonly value: AdministrationCampaignDetailType;
    }
  | { readonly status: "error"; readonly message: string };

type AudienceSlot =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "none" }
  | { readonly status: "loaded"; readonly title: string }
  | { readonly status: "error"; readonly message: string };

type RecipientsSlot =
  | { readonly status: "loading" }
  | { readonly status: "no-audience" }
  | {
      readonly status: "loaded";
      readonly count: number;
      readonly previewToken: string | null;
      readonly audienceTitle: string | null;
      readonly locales: readonly Locale[];
    }
  | { readonly status: "error"; readonly message: string };

type SummaryState = {
  readonly campaign: CampaignSlot;
  readonly audience: AudienceSlot;
  readonly recipients: RecipientsSlot;
};

const initialSummaryState = (): SummaryState => ({
  campaign: { status: "loading" },
  audience: { status: "idle" },
  recipients: { status: "loading" },
});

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

  const loadAudience = useCampaignOperation("getCampaignAudience", {
    failureCopy: previewLoadFailureCopy,
    onSuccess: (audience) => {
      if (!openRef.current) return;
      setSummary((current) => ({
        ...current,
        audience: { status: "loaded", title: audience.title },
      }));
    },
    onFailure: (message, failure) => {
      if (!openRef.current) return;
      if (failure?.code === "audience-not-found") {
        setSummary((current) => ({
          ...current,
          audience: { status: "none" },
        }));
        return;
      }
      setSummary((current) => ({
        ...current,
        audience: { status: "error", message },
      }));
    },
  });

  const loadCampaign = useCampaignOperation("getCampaign", {
    failureCopy: previewLoadFailureCopy,
    onSuccess: (campaign) => {
      if (!openRef.current) return;
      if (campaign.audienceId === null) {
        setSummary((current) => ({
          ...current,
          campaign: { status: "loaded", value: campaign },
          audience: { status: "none" },
        }));
        return;
      }
      setSummary((current) => ({
        ...current,
        campaign: { status: "loaded", value: campaign },
        audience: { status: "loading" },
      }));
      loadAudience.execute({ audienceId: campaign.audienceId });
    },
    onFailure: (message) => {
      if (!openRef.current) return;
      setSummary((current) => ({
        ...current,
        campaign: { status: "error", message },
      }));
    },
  });

  const loadRecipients = useCampaignOperation("previewCampaignRecipients", {
    failureCopy: previewLoadFailureCopy,
    onSuccess: (preview) => {
      if (!openRef.current) return;
      // Keep only summary metadata and opaque previewToken; never retain recipient addresses in dialog state.
      setSummary((current) => ({
        ...current,
        recipients: {
          status: "loaded",
          count: preview.totalRecipients ?? preview.recipients.length,
          previewToken: preview.previewToken ?? null,
          audienceTitle: preview.audienceTitle ?? null,
          locales: preview.locales ?? [],
        },
      }));
    },
    onFailure: (message, failure) => {
      if (!openRef.current) return;
      if (
        failure?.code === "campaign-audience-missing" ||
        failure?.code === "audience-not-found"
      ) {
        setSummary((current) => ({
          ...current,
          recipients: { status: "no-audience" },
        }));
        return;
      }
      setSummary((current) => ({
        ...current,
        recipients: { status: "error", message },
      }));
    },
  });

  const loadFreshSummary = () => {
    setSummary(initialSummaryState());
    loadCampaign.execute({ campaignId });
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

  const loadError =
    (summary.campaign.status === "error" && summary.campaign.message) ||
    (summary.audience.status === "error" && summary.audience.message) ||
    (summary.recipients.status === "error" && summary.recipients.message) ||
    null;

  const isLoading =
    loadError === null &&
    (summary.campaign.status === "loading" ||
      summary.audience.status === "idle" ||
      summary.audience.status === "loading" ||
      summary.recipients.status === "loading");

  const campaign =
    summary.campaign.status === "loaded" ? summary.campaign.value : null;
  const loadedRecipients =
    summary.recipients.status === "loaded" ? summary.recipients : null;
  const audienceTitle =
    loadedRecipients?.audienceTitle ??
    (summary.audience.status === "loaded" ? summary.audience.title : null);
  const locales =
    loadedRecipients && loadedRecipients.locales.length > 0
      ? loadedRecipients.locales
      : (campaign?.locales ?? []);
  const previewToken = loadedRecipients?.previewToken ?? null;
  const noAudience =
    !isLoading &&
    loadError === null &&
    (summary.audience.status === "none" ||
      summary.recipients.status === "no-audience");
  const recipientCount = loadedRecipients?.count ?? null;
  const noLanguages =
    !isLoading &&
    loadError === null &&
    campaign !== null &&
    locales.length === 0;
  const zeroRecipients =
    !isLoading && loadError === null && !noAudience && recipientCount === 0;

  const canSubmit =
    !unsavedChanges &&
    !isExecuting &&
    !isLoading &&
    loadError === null &&
    !noAudience &&
    !noLanguages &&
    recipientCount !== null &&
    recipientCount > 0;

  let submitLabel = m.emailCampaignsSendConfirmSubmit({}, { locale });
  if (isExecuting) {
    submitLabel = m.emailCampaignsSendConfirmSubmitting({}, { locale });
  } else if (
    !isLoading &&
    loadError === null &&
    !noAudience &&
    !noLanguages &&
    recipientCount !== null &&
    recipientCount > 0
  ) {
    submitLabel = m.emailCampaignsSendConfirmSubmitWithCount(
      { count: recipientCount },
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
          audienceTitle={audienceTitle}
          campaign={campaign}
          isLoading={isLoading}
          loadError={loadError}
          locale={locale}
          locales={locales}
          onRetry={loadFreshSummary}
          recipientCount={recipientCount}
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
  audienceTitle,
  campaign,
  isLoading,
  loadError,
  locale,
  locales,
  onRetry,
  recipientCount,
}: {
  readonly audienceTitle: string | null;
  readonly campaign: AdministrationCampaignDetailType | null;
  readonly isLoading: boolean;
  readonly loadError: string | null;
  readonly locale: Locale;
  readonly locales: readonly Locale[];
  readonly onRetry: () => void;
  readonly recipientCount: number | null;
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

  if (campaign === null) return null;

  const none = m.emailCampaignsSendConfirmSummaryNone({}, { locale });
  return (
    <dl className="mt-5 grid grid-cols-1 gap-x-4 gap-y-0.5 rounded-xl border border-navy-blue/10 bg-navy-blue/[0.03] px-4 py-3 text-sm sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-y-2">
      <dt className="text-navy-blue/60">
        {m.emailCampaignsSendConfirmSummaryCampaign({}, { locale })}
      </dt>
      <dd className="mb-1.5 min-w-0 break-words font-semibold text-navy-blue sm:mb-0">
        {campaign.title}
      </dd>
      <dt className="text-navy-blue/60">
        {m.emailCampaignsSendConfirmSummaryPurpose({}, { locale })}
      </dt>
      <dd className="mb-1.5 min-w-0 break-words text-navy-blue sm:mb-0">
        {purposeLabels[campaign.purpose]({}, { locale })}
      </dd>
      <dt className="text-navy-blue/60">
        {m.emailCampaignsSendConfirmSummaryAudience({}, { locale })}
      </dt>
      <dd className="mb-1.5 min-w-0 break-words text-navy-blue sm:mb-0">
        {audienceTitle ?? none}
      </dd>
      <dt className="text-navy-blue/60">
        {m.emailCampaignsSendConfirmSummaryLanguages({}, { locale })}
      </dt>
      <dd className="mb-1.5 min-w-0 break-words text-navy-blue sm:mb-0">
        {locales.length > 0 ? describeCampaignLocales(locales) : none}
      </dd>
      <dt className="text-navy-blue/60">
        {m.emailCampaignsSendConfirmSummaryRecipients({}, { locale })}
      </dt>
      <dd className="min-w-0 font-semibold text-navy-blue">
        {recipientCount !== null
          ? m.emailCampaignsSendConfirmRecipientCount(
              { count: recipientCount },
              { locale }
            )
          : none}
      </dd>
    </dl>
  );
}
