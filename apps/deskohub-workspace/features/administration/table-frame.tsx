import type { ReactNode } from "react";
import { cn } from "@/shared/utils";
import { AdministrationListRegion } from "./list-loading";

export function AdministrationTableFrame({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <AdministrationListRegion
      className={cn(
        "overflow-hidden rounded-xl border border-navy-blue/10 bg-white",
        className
      )}
    >
      {children}
    </AdministrationListRegion>
  );
}

export function AdministrationResponsiveTable({
  desktop,
  mobile,
}: {
  readonly desktop: ReactNode;
  readonly mobile: ReactNode;
}) {
  return (
    <AdministrationTableFrame>
      <div className="hidden overflow-x-auto md:block">{desktop}</div>
      <div className="md:hidden">{mobile}</div>
    </AdministrationTableFrame>
  );
}
