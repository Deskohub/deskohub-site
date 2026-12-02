"use client";
import type * as React from "react";

import { cn } from "@/shared/utils";
import { GlassCard } from "./glass-card";

type GlassPanelProps = React.ComponentProps<typeof GlassCard>;

/**
 * A rounded, bordered glass card for light text on a dark backdrop. Callers
 * place it; its content sets its own padding.
 */
function GlassPanel({ className, ...props }: GlassPanelProps) {
  return (
    <GlassCard
      className={cn(
        "rounded-glass-panel border border-white/35 text-white shadow-glass-panel",
        className
      )}
      {...props}
    />
  );
}

export { GlassPanel };
