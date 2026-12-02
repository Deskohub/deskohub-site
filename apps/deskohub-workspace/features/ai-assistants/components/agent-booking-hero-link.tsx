"use client";

import { type Locale, m } from "@/features/i18n";
import Sparkle from "@/shared/components/icons/sparkle";
import { GlassPillButton } from "@/shared/components/ui/paper-surfaces";
import { AgentBookingPicker } from "./agent-booking-picker";

/** The hero's offer to hand the reservation to an AI assistant. */
export function AgentBookingHeroLink({
  className,
  locale,
}: {
  className?: string;
  locale: Locale;
}) {
  return (
    <AgentBookingPicker locale={locale}>
      {(opener) => (
        <GlassPillButton {...opener} className={className}>
          <Sparkle className="size-4.5 shrink-0 text-sunset-yellow" />
          <span className="border-b border-sunset-yellow/60 text-balance transition-colors group-hover:border-sunset-yellow">
            {m.agentBookingHeroLink({}, { locale })}
          </span>
        </GlassPillButton>
      )}
    </AgentBookingPicker>
  );
}
