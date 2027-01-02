import type { ReactNode } from "react";
import { Button } from "react-email";

/**
 * Dark fills with white text: a mail client that darkens the email leaves
 * them alone or turns them into a light fill with dark text, so the label
 * reads either way. A bright fill keeps its colour while its label flips.
 */
const buttonFills = {
  primary: "#b83b06",
  secondary: "#00024f",
} as const;

/** The button of every Workspace email. Place it in a section that aligns it. */
export const EmailButton = ({
  children,
  href,
  variant = "primary",
}: {
  readonly children: ReactNode;
  readonly href: string;
  readonly variant?: keyof typeof buttonFills;
}) => (
  <Button
    className="rounded-full px-7 py-3 text-center text-[14px] font-bold leading-[20px] no-underline"
    href={href}
    rel="noopener"
    style={{ backgroundColor: buttonFills[variant], color: "#ffffff" }}
  >
    {children}
  </Button>
);
