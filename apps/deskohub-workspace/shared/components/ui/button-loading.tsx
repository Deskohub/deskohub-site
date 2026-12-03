import type * as React from "react";
import { ButtonLoadingDie } from "./button-loading-die";

export type ButtonLoadingProps = { readonly loading?: boolean };

export function buttonLoadingContents(children: React.ReactNode) {
  return (
    <>
      {children}
      <ButtonLoadingDie />
    </>
  );
}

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
    children: loading ? buttonLoadingContents(children) : children,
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
