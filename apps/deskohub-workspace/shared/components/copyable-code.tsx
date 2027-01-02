"use client";

import { Copy } from "lucide-react";
import { createPortal } from "react-dom";
import { useClientReady } from "@/shared/browser/use-client-ready";
import { useClipboardCopy } from "@/shared/browser/use-clipboard-copy";
import { Button } from "@/shared/components/ui/button";
import { Toast } from "@/shared/components/ui/toast";
import { cn } from "@/shared/utils";

/**
 * A value the visitor copies as it is, with a Copy button beside it. Both
 * outcomes are announced: success in a toast, failure under the value.
 */
export function CopyableCode({
  copiedMessage,
  copyLabel,
  failedMessage,
  tone = "light",
  value,
}: {
  readonly copiedMessage: string;
  readonly copyLabel: string;
  readonly failedMessage: string;
  /** The background the value sits on. */
  readonly tone?: "light" | "dark";
  readonly value: string;
}) {
  const { copy, status } = useClipboardCopy();
  const clientReady = useClientReady();
  const dark = tone === "dark";

  return (
    <div>
      <div
        className={cn(
          "flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border p-3",
          dark
            ? "border-white/14 bg-black/30"
            : "border-navy-blue/10 bg-navy-blue/4"
        )}
      >
        <code
          className={cn(
            "min-w-0 select-all break-all text-sm",
            dark ? "font-mono leading-6 text-white" : "text-navy-blue"
          )}
        >
          {value}
        </code>
        <Button
          onClick={() => void copy(value)}
          shape="pill"
          size="sm"
          type="button"
          variant="secondary"
          wrap
        >
          <Copy aria-hidden="true" className="size-4 shrink-0" />
          {copyLabel}
        </Button>
      </div>
      <span
        className={cn("block text-sm", dark ? "text-white" : "text-navy-blue")}
        role="status"
      >
        {status === "failed" && failedMessage}
      </span>
      {clientReady &&
        createPortal(
          <Toast open={status === "copied"}>{copiedMessage}</Toast>,
          document.body
        )}
    </div>
  );
}
