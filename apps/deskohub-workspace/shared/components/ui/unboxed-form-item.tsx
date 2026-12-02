"use client";

import type * as React from "react";
import { FormItem } from "./form";

/**
 * A `FormItem` that renders no box of its own (`display: contents`), so its
 * children join the parent grid or flex layout directly. Its field still gets
 * the item's ids for label, control and message.
 */
function UnboxedFormItem(
  props: Omit<React.ComponentProps<typeof FormItem>, "className">
) {
  return <FormItem className="contents" {...props} />;
}

export { UnboxedFormItem };
