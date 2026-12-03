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

function loadingSlotChild(
  children: React.ReactNode,
  tabIndex?: number
): {
  child: React.ReactNode;
  externalDie: boolean;
} {
  if (!isValidElement<SlotChildProps>(children)) {
    return { child: children, externalDie: false };
  }

  const child = children.props;
  const anchor = children.type === "a";
  // Router links keep their destination prop and mounted anchor. The
  // capture handlers below cancel activation before it reaches the router.
  const link = anchor || child.href !== undefined;
  const input = children.type === "input";
  // biome-ignore lint/plugin: React uses string element types for DOM tags.
  const customComponent = typeof children.type !== "string";
  const content = child.asChild
    ? loadingSlotChild(child.children, child.tabIndex ?? tabIndex)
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
      ...((children.type === "button" ||
        input ||
        (customComponent && !link)) && {
        disabled: true,
      }),
      ...(anchor && {
        href: undefined,
        role: children.props.role ?? "link",
      }),
      onAuxClickCapture: blockActivation,
      onClickCapture: blockActivation,
      onKeyDownCapture: blockKeyboardActivation,
      onPointerDownCapture: blockActivation,
      tabIndex: link ? (child.tabIndex ?? tabIndex ?? 0) : -1,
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
  const state = loadingSlotChild(children, props.tabIndex);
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
    const slot = props.asChild
      ? loadingSlotChild(props.children, props.tabIndex)
      : undefined;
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
