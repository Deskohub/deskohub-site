"use client";

import type { ReactNode } from "react";
import { Button } from "@/shared/components/ui/button";

/** Reloads the page the visitor is on, its query included. */
export function ReloadPageButton({
  children,
}: {
  readonly children: ReactNode;
}) {
  return (
    <Button onClick={() => window.location.reload()} type="button">
      {children}
    </Button>
  );
}
