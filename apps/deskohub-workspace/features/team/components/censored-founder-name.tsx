"use client";

import { cn } from "@/shared/utils";
import { useCensoredFounderName } from "./use-censored-founder-name";

type CensoredFounderNameProps = {
  className?: string;
};

export function CensoredFounderName({ className }: CensoredFounderNameProps) {
  const label = useCensoredFounderName();

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block whitespace-nowrap font-mono text-lg font-medium tracking-wide text-white drop-shadow-founder-name",
        className
      )}
    >
      {label}
    </span>
  );
}
