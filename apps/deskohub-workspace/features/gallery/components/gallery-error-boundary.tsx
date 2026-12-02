"use client";

import type { ReactNode } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { m } from "@/features/i18n";

type GalleryErrorBoundaryProps = {
  children: ReactNode;
};

export function GalleryErrorBoundary({ children }: GalleryErrorBoundaryProps) {
  return <ErrorBoundary fallback={<GalleryError />}>{children}</ErrorBoundary>;
}

function GalleryError() {
  return (
    <div className="mx-auto max-w-2xl rounded-tile border border-chilean-fire/20 bg-white/78 px-5 py-4 text-sm text-navy-blue/78 shadow-panel-xs backdrop-blur">
      <p className="font-semibold text-chilean-fire">{m.galleryErrorTitle()}</p>
      <p className="mt-1">{m.galleryErrorDescription()}</p>
    </div>
  );
}
