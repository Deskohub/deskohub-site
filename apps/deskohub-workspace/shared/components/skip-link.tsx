import { Button } from "@/shared/components/ui/button";

export function SkipLink({ label }: { label: string }) {
  return (
    <div className="@container pointer-events-none fixed inset-x-4 -top-24 z-100 flex focus-within:top-4">
      <div className="pointer-events-auto max-w-full">
        <Button asChild variant="secondary" wrap>
          <a href="#main-content">{label}</a>
        </Button>
      </div>
    </div>
  );
}
