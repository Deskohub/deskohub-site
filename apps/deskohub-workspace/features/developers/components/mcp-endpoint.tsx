"use client";

import { Copy } from "lucide-react";
import { type Locale, m } from "@/features/i18n";
import { useClipboardCopy } from "@/shared/browser/use-clipboard-copy";
import { Button } from "@/shared/components/ui/button";
import { Toast } from "@/shared/components/ui/toast";

export function McpEndpoint({ url, locale }: { url: string; locale: Locale }) {
  const { copy, status } = useClipboardCopy();

  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-navy-blue/10 bg-navy-blue/4 p-3">
        <code className="min-w-0 select-all break-all text-sm text-navy-blue">
          {url}
        </code>
        <Button
          onClick={() => void copy(url)}
          shape="pill"
          size="sm"
          type="button"
          variant="secondary"
          wrap
        >
          <Copy aria-hidden="true" className="size-4 shrink-0" />
          {m.agentBookingCopyMcpServerUrl({}, { locale })}
        </Button>
      </div>
      <span className="block text-sm text-navy-blue" role="status">
        {status === "failed" && m.agentBookingCopyFailed({}, { locale })}
      </span>
      <Toast open={status === "copied"}>
        {m.agentBookingMcpServerUrlCopied({}, { locale })}
      </Toast>
    </div>
  );
}
