import type * as React from "react";

export type ButtonLoadingProps = { readonly loading?: boolean };

export function buttonLoadingProps({
  "aria-busy": busy,
  children,
  className,
  disabled,
  loading,
}: ButtonLoadingProps &
  Pick<
    React.ComponentProps<"button">,
    "aria-busy" | "children" | "className" | "disabled"
  >) {
  return {
    "aria-busy": loading || busy,
    className,
    disabled: loading || disabled,
    ...(loading && { "data-button-loading": "" }),
    children,
  };
}

export function NativeButton({
  "aria-busy": busy,
  children,
  className,
  disabled,
  loading,
  ...props
}: React.ComponentProps<"button"> & ButtonLoadingProps) {
  return (
    <button
      {...props}
      {...buttonLoadingProps({
        "aria-busy": busy,
        children,
        className,
        disabled,
        loading,
      })}
    />
  );
}
