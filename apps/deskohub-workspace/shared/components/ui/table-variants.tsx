import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { TableCell, TableHead, TableRow } from "@/shared/components/ui/table";
import { cn } from "@/shared/utils";

const tableRowVariants = cva("", {
  variants: {
    tone: {
      default: "",
      header: "hover:bg-transparent",
      selected: "bg-navy-blue/[0.025]",
      detail: "bg-table-detail hover:bg-table-detail",
    },
    activation: {
      none: "",
      focusable:
        "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-burned-orange",
    },
  },
  defaultVariants: { activation: "none", tone: "default" },
});

const tableCellVariants = cva("", {
  variants: {
    textAlign: { start: "", end: "text-right" },
    inset: { default: "", detail: "border-t border-navy-blue/10 p-5" },
  },
  defaultVariants: { textAlign: "start", inset: "default" },
});

/** A table row with a tone (selected, detail, header) and optional keyboard activation styling. */
function TableRowVariant({
  activation,
  className,
  tone,
  ...props
}: React.ComponentProps<typeof TableRow> &
  VariantProps<typeof tableRowVariants>) {
  return (
    <TableRow
      className={cn(tableRowVariants({ activation, tone }), className)}
      {...props}
    />
  );
}

/** A table cell with alignment and an inset for expanded detail content. */
function TableCellVariant({
  textAlign,
  className,
  inset,
  ...props
}: React.ComponentProps<typeof TableCell> &
  VariantProps<typeof tableCellVariants>) {
  return (
    <TableCell
      className={cn(tableCellVariants({ textAlign, inset }), className)}
      {...props}
    />
  );
}

/** A table header cell with alignment. */
function TableHeadVariant({
  textAlign,
  className,
  ...props
}: React.ComponentProps<typeof TableHead> &
  Pick<VariantProps<typeof tableCellVariants>, "textAlign">) {
  return (
    <TableHead
      className={cn(tableCellVariants({ textAlign }), className)}
      {...props}
    />
  );
}

export { TableCellVariant, TableHeadVariant, TableRowVariant };
