"use client";
import { cva } from "class-variance-authority";
import type * as React from "react";
import { GlassCard } from "@/shared/components/ui/glass-card";
import { cn } from "@/shared/utils";

const glassPanelVariants = cva(
  "rounded-glass-panel border border-white/35 text-white shadow-glass-panel"
);

type GlassPanelProps = React.ComponentProps<typeof GlassCard>;

/**
 * A rounded, bordered glass card for light text on a dark backdrop. Callers
 * place it; its content sets its own padding.
 */
function GlassPanel({ className, ...props }: GlassPanelProps) {
  return (
    <GlassCard className={cn(glassPanelVariants(), className)} {...props} />
  );
}

export { GlassPanel };
