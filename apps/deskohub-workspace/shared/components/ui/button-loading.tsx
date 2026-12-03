import { Loader2 } from "lucide-react";
import type * as React from "react";
import { isValidElement } from "react";
import { cn } from "@/shared/utils";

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
    className: loading ? cn("relative", className) : className,
    disabled: loading || disabled,
    children: loading ? (
      <>
        <span className="flex min-w-0 [align-items:inherit] [flex-direction:inherit] [gap:inherit] [justify-content:inherit] opacity-0">
          {children}
        </span>
        <span
          aria-hidden="true"
          className="absolute inset-0 grid place-items-center"
        >
          <Loader2 className="size-4 motion-safe:animate-spin" />
        </span>
      </>
    ) : (
      children
    ),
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

type SlottedButtonProps = React.ComponentProps<"button"> & {
  readonly asChild?: boolean;
};

export function LoadingSlottedButton({
  children,
  className,
  fallbackRole = "link",
  ...props
}: SlottedButtonProps & { readonly fallbackRole?: "button" | "link" }) {
  if (!isValidElement<React.ComponentProps<"span">>(children)) return null;

  const child = children.props;
  const state = buttonLoadingProps({
    children: child.children,
    className: cn(className, child.className),
    loading: true,
  });

  // Render the labelled, disabled placeholder without mounting the action or destination.
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: The loading placeholder keeps the role and accessible name of the slotted control.
    <span
      aria-busy={state["aria-busy"]}
      aria-disabled
      aria-label={child["aria-label"] ?? props["aria-label"]}
      aria-labelledby={child["aria-labelledby"] ?? props["aria-labelledby"]}
      className={state.className}
      id={child.id ?? props.id}
      role={child.role ?? props.role ?? fallbackRole}
      style={{ ...props.style, ...child.style }}
      tabIndex={-1}
      title={child.title ?? props.title}
    >
      {state.children}
    </span>
  );
}

export function withButtonLoading<Props extends SlottedButtonProps>(
  Primitive: React.ComponentType<Props>
) {
  return function LoadingButton({
    loading,
    ...props
  }: Props & ButtonLoadingProps) {
    const primitiveProps = props as Props;
    if (!loading) return <Primitive {...primitiveProps} />;
    if (props.asChild)
      return <LoadingSlottedButton {...props} fallbackRole="button" />;
    return (
      <Primitive
        {...primitiveProps}
        {...buttonLoadingProps({ ...props, loading })}
      />
    );
  };
}
