import { type Locale, m } from "@/features/i18n";
import { CopyableCode } from "@/shared/components/copyable-code";

export function McpEndpoint({ url, locale }: { url: string; locale: Locale }) {
  return (
    <CopyableCode
      copiedMessage={m.agentBookingMcpServerUrlCopied({}, { locale })}
      copyLabel={m.agentBookingCopyMcpServerUrl({}, { locale })}
      failedMessage={m.agentBookingCopyFailed({}, { locale })}
      value={url}
    />
  );
}
