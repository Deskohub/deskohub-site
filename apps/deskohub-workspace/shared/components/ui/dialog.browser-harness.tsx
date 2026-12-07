import Link from "next/link";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "./dialog";
import { FieldControlButton } from "./field-control-button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from "./sheet";

function SlottedButtonFixture() {
  const [loading, setLoading] = useState(false);
  return (
    <section>
      <button type="button" onClick={() => setLoading(!loading)}>
        Toggle slotted controls
      </button>
      <details>
        <summary>Show extra content</summary>
        <div className="h-6" />
      </details>
      <Button asChild loading={loading}>
        <a data-test-id="loading-anchor" href="/contact">
          Contact
        </a>
      </Button>
      <Button asChild loading={loading} variant="link">
        <Link data-test-id="loading-router-link" href="#destination">
          Contact
        </Link>
      </Button>
      <div className="flex w-100">
        <Button asChild className="flex-1" loading={loading}>
          <input type="button" value="Fill flex row" />
        </Button>
      </div>
      <div className="flex w-100">
        <Button asChild fullWidth className="sm:w-auto" loading={loading}>
          <input type="button" value="Responsive width" />
        </Button>
      </div>
    </section>
  );
}

function LoadingFocusFixture() {
  const [loading, setLoading] = useState(false);
  return (
    <div data-test-id="loading-focus">
      <Button data-test-id="before-trigger" type="button">
        Before
      </Button>
      <details>
        <Dialog>
          <DialogTrigger
            asChild
            loading={loading}
            onFocus={() => setLoading(true)}
          >
            <summary>Manage access</summary>
          </DialogTrigger>
        </Dialog>
      </details>
      <Button data-test-id="after-trigger" type="button">
        After
      </Button>
    </div>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("The dialog browser harness root is missing.");

createRoot(root).render(
  <>
    <Dialog>
      <DialogTrigger>Open dialog</DialogTrigger>
      <DialogContent locale="en-US">
        <DialogTitle>Reservation dialog</DialogTitle>
        <DialogDescription>Choose a reservation option.</DialogDescription>
      </DialogContent>
    </Dialog>
    <Dialog>
      <DialogTrigger asChild>
        <Button data-test-id="idle-trigger" size="sm">
          <span aria-hidden className="opacity-50">
            +
          </span>
          Rename
        </Button>
      </DialogTrigger>
    </Dialog>
    <Dialog>
      <DialogTrigger asChild loading>
        <Button data-test-id="loading-trigger" size="sm">
          <span aria-hidden className="opacity-50">
            +
          </span>
          Rename
        </Button>
      </DialogTrigger>
    </Dialog>
    <details>
      <Button asChild loading size="sm">
        <summary>Reconcile access</summary>
      </Button>
      <p>Access details</p>
    </details>
    <LoadingFocusFixture />
    <SlottedButtonFixture />
    <div className="@container/field relative w-44">
      <div className="h-10" />
      <FieldControlButton aria-label="Calendar" loading>
        <span aria-hidden>+</span>
      </FieldControlButton>
    </div>
    <Sheet>
      <SheetTrigger>Open sheet</SheetTrigger>
      <SheetContent locale="en-US">
        <SheetTitle>Reservation sheet</SheetTitle>
        <SheetDescription>Choose a reservation option.</SheetDescription>
      </SheetContent>
    </Sheet>
  </>
);
