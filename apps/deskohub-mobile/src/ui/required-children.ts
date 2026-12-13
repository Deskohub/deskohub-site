import type {
  ComponentPropsWithRef,
  ElementType,
  JSXElementConstructor,
  ReactNode,
} from "react";

/** Narrow the rendered component's children without adding a wrapper to the native tree. */
export type WithRequiredChildren<
  Component extends ElementType,
  Slots extends ReactNode[],
> = JSXElementConstructor<
  Omit<ComponentPropsWithRef<Component>, "children"> & { children: Slots }
>;
