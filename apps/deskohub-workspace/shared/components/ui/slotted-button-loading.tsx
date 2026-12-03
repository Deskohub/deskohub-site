"use client";

import { Slot } from "@radix-ui/react-slot";
import type * as React from "react";
import { cloneElement, isValidElement } from "react";
import { type ButtonLoadingProps, buttonLoadingProps } from "./button-loading";

type SlottedButtonProps = React.ComponentProps<"button"> & {
  readonly asChild?: boolean;
};

function blockActivation(event: React.SyntheticEvent) {
  event.preventDefault();
  event.stopPropagation();
}

function loadingSlotChild(children: React.ReactNode) {
  if (
    !isValidElement<
      React.ComponentProps<"button"> & { readonly href?: string }
    >(children)
  ) {
    return children;
  }

  return cloneElement(children, {
    "aria-busy": true,
    "aria-disabled": true,
    // biome-ignore lint/plugin: React uses string element types for DOM tags. Custom button components own their disabled prop.
    ...((children.type === "button" || typeof children.type !== "string") && {
      disabled: true,
    }),
    ...(children.type === "a" && {
      href: undefined,
      role: children.props.role ?? "link",
    }),
    onAuxClickCapture: blockActivation,
    onClickCapture: blockActivation,
    onKeyDownCapture: blockActivation,
    onPointerDownCapture: blockActivation,
    tabIndex: -1,
  });
}

export function LoadingSlot({
  children,
  className,
  ...props
}: React.ComponentProps<typeof Slot>) {
  const state = buttonLoadingProps({ children, className, loading: true });
  return (
    <Slot {...props} className={state.className} data-button-loading="">
      {loadingSlotChild(children)}
    </Slot>
  );
}

export function withButtonLoading<Props extends SlottedButtonProps>(
  Primitive: React.ComponentType<Props>
) {
  return function LoadingButton(props: Props & ButtonLoadingProps) {
    if (!props.loading) return <Primitive {...props} loading={undefined} />;
    return (
      <Primitive
        {...props}
        {...buttonLoadingProps(props)}
        disabled={props.asChild ? props.disabled : true}
        loading={undefined}
      >
        {props.asChild ? loadingSlotChild(props.children) : props.children}
      </Primitive>
    );
  };
}
