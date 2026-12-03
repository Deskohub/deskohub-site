"use client";

import { Slot } from "@radix-ui/react-slot";
import type * as React from "react";
import { cloneElement, isValidElement } from "react";
import {
  type ButtonLoadingProps,
  buttonLoadingContents,
  buttonLoadingProps,
} from "./button-loading";
import { ButtonLoadingDie } from "./button-loading-die";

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

type SlotChildProps = SlottedButtonProps &
  ButtonLoadingProps & { readonly href?: string };

function loadingSlotChild(children: React.ReactNode): {
  child: React.ReactNode;
  externalDie: boolean;
} {
  if (!isValidElement<SlotChildProps>(children)) {
    return { child: children, externalDie: false };
  }

  const child = children.props;
  if (children.type !== "a" && child.href !== undefined) {
    // Router links require an href. Keep their anchor presentation during
    // loading without mounting a navigable link.
    return {
      externalDie: false,
      child: (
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
      ),
    };
  }

  const input = children.type === "input";
  // biome-ignore lint/plugin: React uses string element types for DOM tags.
  const customComponent = typeof children.type !== "string";
  const content = child.asChild
    ? loadingSlotChild(child.children)
    : {
        child:
          input || child.loading
            ? child.children
            : buttonLoadingContents(child.children),
        externalDie: input,
      };

  return {
    externalDie: content.externalDie,
    child: cloneElement(children, {
      children: content.child,
      "aria-busy": true,
      "aria-disabled": true,
      ...((children.type === "button" || input || customComponent) && {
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
    }),
  };
}

function withExternalDie(control: React.ReactElement, externalDie: boolean) {
  return externalDie ? (
    <span data-button-loading-input="">
      {control}
      <ButtonLoadingDie inputOverlay />
    </span>
  ) : (
    control
  );
}

export function LoadingSlot({
  children,
  loading,
  ...props
}: React.ComponentProps<typeof Slot> & ButtonLoadingProps) {
  if (!loading) return <Slot {...props}>{children}</Slot>;
  const state = loadingSlotChild(children);
  return withExternalDie(
    <Slot {...props} data-button-loading="">
      {state.child}
    </Slot>,
    state.externalDie
  );
}

export function withButtonLoading<Props extends SlottedButtonProps>(
  Primitive: React.ComponentType<Props>
) {
  return function LoadingButton(props: Props & ButtonLoadingProps) {
    if (!props.loading) return <Primitive {...props} loading={undefined} />;
    const state = buttonLoadingProps(props);
    const slot = props.asChild ? loadingSlotChild(props.children) : undefined;
    return withExternalDie(
      <Primitive
        {...props}
        {...state}
        disabled={props.asChild ? props.disabled : true}
        loading={undefined}
      >
        {slot ? slot.child : state.children}
      </Primitive>,
      slot?.externalDie ?? false
    );
  };
}
