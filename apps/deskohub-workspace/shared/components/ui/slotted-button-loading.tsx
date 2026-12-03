"use client";

import { Slot } from "@radix-ui/react-slot";
import type * as React from "react";
import { cloneElement, isValidElement } from "react";
import {
  type ButtonLoadingProps,
  buttonLoadingContents,
  buttonLoadingProps,
} from "./button-loading";

type SlottedButtonProps = React.ComponentProps<"button"> & {
  readonly asChild?: boolean;
};

function blockActivation(event: React.SyntheticEvent) {
  event.preventDefault();
  event.stopPropagation();
}

function blockKeyboardActivation(event: React.KeyboardEvent) {
  if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) {
    blockActivation(event);
  }
}

function loadingSlotChild(children: React.ReactNode) {
  if (
    !isValidElement<
      React.ComponentProps<"button"> & { readonly href?: string }
    >(children)
  ) {
    return children;
  }

  const child = children.props;
  if (children.type !== "a" && child.href !== undefined) {
    // Router links require an href. Keep their anchor presentation during
    // loading without mounting a navigable link.
    return (
      // biome-ignore lint/a11y/useAriaPropsSupportedByRole: The loading anchor keeps the original interactive link role and label.
      // biome-ignore lint/a11y/useValidAnchor: The loading link intentionally has no destination.
      <a
        aria-busy="true"
        aria-current={child["aria-current"]}
        aria-describedby={child["aria-describedby"]}
        aria-disabled="true"
        aria-label={child["aria-label"]}
        aria-labelledby={child["aria-labelledby"]}
        className={child.className}
        id={child.id}
        key={children.key}
        role={child.role ?? "link"}
        style={child.style}
        tabIndex={-1}
        title={child.title}
        onAuxClickCapture={blockActivation}
        onClickCapture={blockActivation}
        onKeyDownCapture={blockKeyboardActivation}
        onPointerDownCapture={blockActivation}
      >
        {buttonLoadingContents(child.children)}
      </a>
    );
  }

  return cloneElement(children, {
    children: buttonLoadingContents(child.children),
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
    onKeyDownCapture: blockKeyboardActivation,
    onPointerDownCapture: blockActivation,
    tabIndex: -1,
  });
}

export function LoadingSlot({
  children,
  className,
  ...props
}: React.ComponentProps<typeof Slot>) {
  return (
    <Slot {...props} className={className} data-button-loading="">
      {loadingSlotChild(children)}
    </Slot>
  );
}

export function withButtonLoading<Props extends SlottedButtonProps>(
  Primitive: React.ComponentType<Props>
) {
  return function LoadingButton(props: Props & ButtonLoadingProps) {
    if (!props.loading) return <Primitive {...props} loading={undefined} />;
    const state = buttonLoadingProps(props);
    return (
      <Primitive
        {...props}
        {...state}
        disabled={props.asChild ? props.disabled : true}
        loading={undefined}
      >
        {props.asChild ? loadingSlotChild(props.children) : state.children}
      </Primitive>
    );
  };
}
