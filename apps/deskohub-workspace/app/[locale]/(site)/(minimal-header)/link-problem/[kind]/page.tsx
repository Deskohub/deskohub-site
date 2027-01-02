import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import {
  emailLinkKinds,
  isEmailLinkKind,
} from "@/features/email-links/email-link-kind";
import { EmailLinkProblem } from "@/features/email-links/email-link-problem";

// The page a link from our email opens when it doesn't work. It answers 404
// the way the site's catch-all page does: the metadata throw gives the status
// and the shell shows the content, which `not-found.tsx` then keeps.
export const instant = true;

type LinkProblemParams = { readonly params: Promise<{ kind: string }> };

export const generateStaticParams = () =>
  emailLinkKinds.map((kind) => ({ kind }));

export function generateMetadata(): never {
  notFound();
}

async function UnusableLink(): Promise<never> {
  await connection();
  notFound();
}

export default async function LinkProblemPage({ params }: LinkProblemParams) {
  const { kind } = await params;
  if (!isEmailLinkKind(kind)) notFound();

  return (
    <Suspense fallback={<EmailLinkProblem />}>
      <UnusableLink />
    </Suspense>
  );
}
