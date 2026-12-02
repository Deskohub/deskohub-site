import { cva } from "class-variance-authority";
import type * as React from "react";
import { Input } from "@/shared/components/ui/input";
import { cn } from "@/shared/utils";

/** Class names that set a typed confirmation code apart from prose. */
const codeInputVariants = cva("font-mono uppercase tracking-code");

/** An `Input` for a code the person types character by character. */
function CodeInput({
  className,
  ...props
}: React.ComponentProps<typeof Input>) {
  return <Input className={cn(codeInputVariants(), className)} {...props} />;
}

export { CodeInput };
