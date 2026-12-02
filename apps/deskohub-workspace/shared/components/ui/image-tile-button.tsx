import type * as React from "react";
import { cn } from "@/shared/utils";
import { UnstyledButton } from "./unstyled-button";

type ImageTileButtonProps = React.ComponentProps<typeof UnstyledButton>;

/**
 * An image tile that opens a lightbox: a rounded, zoom-cursor hit area that
 * clips the image inside it. Place and size it with `className`; children
 * fill it absolutely and can react to `group-hover`.
 */
function ImageTileButton({ className, ...props }: ImageTileButtonProps) {
  return (
    <UnstyledButton
      className={cn(
        "group relative block cursor-zoom-in overflow-hidden rounded-tile bg-navy-blue/8 p-0 text-left focus-visible:outline-3 focus-visible:outline-offset-4 focus-visible:outline-burned-orange",
        className
      )}
      {...props}
    />
  );
}

export { ImageTileButton };
