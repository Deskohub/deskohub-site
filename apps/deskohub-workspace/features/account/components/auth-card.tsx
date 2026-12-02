import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "@/shared/utils";

/**
 * The card every sign-in step renders in, on its page and in its modal.
 * Takes the place of `Card` with its own corners, translucent fill and
 * floating shadow.
 */
export function AuthCard({
  children,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & { readonly children: ReactNode }) {
  return (
    <div
      className={cn(
        "rounded-3xl border border-white/70 bg-white/94 shadow-auth-card",
        className
      )}
      {...props}
    >
      <div className="p-8 sm:p-10">{children}</div>
    </div>
  );
}

/** The full-page backdrop of an auth page that renders without a modal. */
export function AuthPageShell({ children }: { readonly children: ReactNode }) {
  return (
    <main className="relative min-h-[calc(100vh-var(--site-header-height))] overflow-hidden bg-surface-sand px-4 pb-20 pt-[calc(var(--site-header-height)+4rem)] sm:px-6">
      <div className="pointer-events-none absolute inset-0 bg-(image:--background-auth-glow)" />
      <div className="relative mx-auto flex max-w-lg justify-center">
        {children}
      </div>
    </main>
  );
}
