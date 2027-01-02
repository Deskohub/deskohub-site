"use client";

import { Check, Copy } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { customerMcpServerUrl } from "@/features/account/customer-agent-routes";
import { getLocalizedPagePath, type Locale, m } from "@/features/i18n";
import {
  type ClipboardCopyStatus,
  useClipboardCopy,
} from "@/shared/browser/use-clipboard-copy";
import Sparkle from "@/shared/components/icons/sparkle";
import { Button } from "@/shared/components/ui/button";
import { EyebrowDialogTitle } from "@/shared/components/ui/paper-surfaces";
import { cn } from "@/shared/utils";
import {
  agentBookingAssistants,
  assistantSettingsLinks,
  assistantSettingsUrls,
  type ConnectableAssistant,
  getAgentBookingInstruction,
  getAssistantName,
  getChatGptQuestionUrl,
  getConnectorGuide,
  isConnectableAssistant,
} from "../agent-booking-assistants";
import { AssistantMark } from "./assistant-marks";
import { GuideText } from "./guide-text";

/** The assistant being connected, and how copying the address for it went. */
type Connecting = {
  readonly assistant: ConnectableAssistant;
  readonly copy: ClipboardCopyStatus;
};

/**
 * The picker's body inside a dialog or sheet: one tile per assistant, the
 * copy actions for any other agent, and the AI assistants guide. Claude's and
 * Grok's tiles open their connector settings in a new tab and copy the
 * address to paste there. The steps and the copy's outcome stay in the picker
 * for when the customer comes back. ChatGPT's tile opens a chat.
 */
export function AgentBookingPickerContent({ locale }: { locale: Locale }) {
  const instruction = getAgentBookingInstruction(locale);
  const { copy } = useClipboardCopy();
  const [connecting, setConnecting] = useState<Connecting>();

  // The copy starts inside the click, before the new tab takes the focus the
  // clipboard needs.
  const connect = async (assistant: ConnectableAssistant) => {
    setConnecting({ assistant, copy: "idle" });
    const outcome = await copy(customerMcpServerUrl);
    setConnecting((current) =>
      current?.assistant === assistant ? { assistant, copy: outcome } : current
    );
  };

  return (
    <>
      <div className="flex items-center gap-2 pr-10">
        <Sparkle className="size-4.5 shrink-0 text-sunset-yellow" />
        <EyebrowDialogTitle>
          {m.agentBookingPickerTitle({}, { locale })}
        </EyebrowDialogTitle>
      </div>
      <ul className="mt-6 grid grid-cols-[repeat(auto-fit,minmax(min(100%,5.5rem),1fr))] gap-2 sm:gap-2.5">
        {agentBookingAssistants.map((assistant) => {
          const name = getAssistantName(assistant);
          const connectable = isConnectableAssistant(assistant);
          return (
            <li key={assistant}>
              <a
                aria-label={(connectable
                  ? m.agentBookingOpenConnectors
                  : m.agentBookingOpenInAssistant)(
                  { assistant: name },
                  { locale }
                )}
                className="flex h-full flex-col items-center gap-2 rounded-agent-tile bg-white px-0.5 pt-3.5 pb-3 text-agent-tile text-navy-blue ring-1 ring-navy-blue/7 transition-shadow hover:ring-burned-orange/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-burned-orange sm:text-sm"
                href={
                  connectable
                    ? assistantSettingsUrls[assistant]
                    : getChatGptQuestionUrl(locale)
                }
                onClick={
                  connectable ? () => void connect(assistant) : undefined
                }
                rel="noopener"
                target="_blank"
              >
                <span className="grid size-10 place-items-center rounded-xl bg-paper-tile sm:size-11">
                  <AssistantMark assistant={assistant} className="size-6" />
                </span>
                {name}
              </a>
            </li>
          );
        })}
      </ul>
      <ConnectorSteps connecting={connecting} locale={locale} />
      <div className="mt-5 flex flex-wrap items-center gap-2.5">
        <CopyPill
          labels={{
            idle: m.agentBookingCopyInstruction({}, { locale }),
            copied: m.agentBookingInstructionCopied({}, { locale }),
            failed: m.agentBookingCopyFailed({}, { locale }),
          }}
          text={instruction}
        />
        <CopyPill
          labels={{
            idle: m.agentBookingCopyMcpServerUrl({}, { locale }),
            copied: m.agentBookingMcpServerUrlCopied({}, { locale }),
            failed: m.agentBookingCopyFailed({}, { locale }),
          }}
          text={customerMcpServerUrl}
        />
        <Link
          className="text-sm text-navy-blue/75 underline underline-offset-3 transition-colors hover:text-burned-orange focus-visible:text-burned-orange sm:ml-auto"
          href={getLocalizedPagePath(locale, "/[locale]/ai-assistants")}
        >
          {m.agentBookingHowItWorks({}, { locale })}
        </Link>
      </div>
    </>
  );
}

/**
 * What the tiles do, then how to finish in the assistant chosen. The status
 * region stays mounted, so the copy's outcome is announced.
 */
function ConnectorSteps({
  connecting,
  locale,
}: {
  connecting: Connecting | undefined;
  locale: Locale;
}) {
  const guide = connecting && getConnectorGuide(connecting.assistant, locale);

  return (
    <div className="mt-4 space-y-3 wrap-break-word text-sm leading-6 text-navy-blue/78">
      {!connecting && <p>{m.agentBookingPickerHint({}, { locale })}</p>}
      <p
        className={cn(
          "font-medium text-navy-blue empty:hidden",
          connecting?.copy === "failed" && "text-danger"
        )}
        role="status"
      >
        {connecting?.copy === "copied" &&
          m.agentBookingAddressCopied(
            { assistant: getAssistantName(connecting.assistant) },
            { locale }
          )}
        {connecting?.copy === "failed" &&
          m.agentBookingAddressCopyFailed({}, { locale })}
      </p>
      {guide && (
        <>
          <code className="block select-all break-all rounded-xl border border-navy-blue/10 bg-navy-blue/4 p-3 text-sm text-navy-blue">
            {customerMcpServerUrl}
          </code>
          <ol className="list-decimal space-y-1.5 pl-5 marker:font-semibold marker:text-burned-orange">
            {guide.steps.map((step) => (
              <li className="pl-1" key={step}>
                <GuideText links={assistantSettingsLinks} text={step} />
              </li>
            ))}
          </ol>
          <p>{guide.plans}</p>
        </>
      )}
    </div>
  );
}

const copyStatuses = ["idle", "copied", "failed"] as const;

/**
 * Copies `text` and shows the outcome in place for a moment. Every label
 * takes the same cell, so the pill keeps the width of its longest one. Its
 * status region empties when the outcome resets, so copying again is
 * announced again.
 */
function CopyPill({
  labels,
  text,
}: {
  labels: Readonly<Record<ClipboardCopyStatus, string>>;
  text: string;
}) {
  const { status, copy } = useClipboardCopy();
  const StatusIcon = status === "copied" ? Check : Copy;

  return (
    <>
      <Button
        caps
        onClick={() => copy(text)}
        shape="pill"
        size="sm"
        tone={
          (
            {
              idle: "tinted",
              copied: "tinted-success",
              failed: "danger",
            } as const
          )[status]
        }
        type="button"
        variant="ghost"
        wrap
      >
        <StatusIcon aria-hidden className="size-4 shrink-0" />
        <span className="grid min-w-0 text-left wrap-anywhere">
          {copyStatuses.map((labelStatus) => (
            <span
              aria-hidden={labelStatus !== status}
              className={cn(
                "col-start-1 row-start-1",
                labelStatus !== status && "invisible"
              )}
              key={labelStatus}
            >
              {labels[labelStatus]}
            </span>
          ))}
        </span>
      </Button>
      <span className="sr-only" role="status">
        {status === "idle" ? "" : labels[status]}
      </span>
    </>
  );
}
