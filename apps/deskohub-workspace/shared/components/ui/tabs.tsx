"use client";

import * as TabsPrimitive from "@radix-ui/react-tabs";
import type * as React from "react";
import { cn } from "@/shared/utils";
import type { ButtonLoadingProps } from "./button-loading";
import { withButtonLoading } from "./slotted-button-loading";

const Tabs = TabsPrimitive.Root;
const TabButton = withButtonLoading(TabsPrimitive.Trigger);

function TabsList({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      className={cn(
        "flex h-auto max-w-full flex-wrap items-center gap-1 rounded-md border border-navy-blue/15 bg-navy-blue/5 p-1",
        className
      )}
      {...props}
    />
  );
}

function TabsTrigger({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger> & ButtonLoadingProps) {
  return (
    <TabButton
      className={cn(
        "inline-flex min-h-7 items-center justify-center gap-1.5 whitespace-nowrap rounded px-2.5 py-1 font-medium text-navy-blue/70 text-sm transition hover:text-navy-blue focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-burned-orange disabled:pointer-events-none button-disabled:opacity-50 data-[state=active]:bg-white data-[state=active]:text-navy-blue data-[state=active]:shadow-sm",
        className
      )}
      {...props}
    />
  );
}

function TabsContent({
  className,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      className={cn("focus-visible:outline-none", className)}
      {...props}
    />
  );
}

export { Tabs, TabsContent, TabsList, TabsTrigger };
