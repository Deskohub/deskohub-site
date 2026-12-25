import Link from "next/link";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Button } from "./button";
import { CardDialogContent } from "./card-dialog-content";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from "./dialog";
import { DialogSheetContent } from "./dialog-sheet";
import { FieldControlButton } from "./field-control-button";
import { FlushDialogContent } from "./flush-dialog-content";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from "./sheet";
import { WideDialogContent } from "./wide-dialog-content";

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

/** Longer than any small screen, with an action at its very end. */
function TallContent({ surface }: { readonly surface: string }) {
  return (
    <div>
      <DialogTitle>Tall {surface}</DialogTitle>
      <DialogDescription>Choose a reservation option.</DialogDescription>
      <div className="h-400" />
      <Button>Last action</Button>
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
    <Dialog>
      <DialogTrigger>Open card</DialogTrigger>
      <CardDialogContent closeLabel="Close">
        <DialogTitle>Reservation card</DialogTitle>
        <DialogDescription>Choose a reservation option.</DialogDescription>
      </CardDialogContent>
    </Dialog>
    <Dialog>
      <DialogTrigger>Open compact</DialogTrigger>
      <DialogSheetContent closeLabel="Close">
        <DialogTitle>Reservation compact</DialogTitle>
        <DialogDescription>Choose a reservation option.</DialogDescription>
      </DialogSheetContent>
    </Dialog>
    <Dialog>
      <DialogTrigger>Open wide</DialogTrigger>
      <WideDialogContent closeLabel="Close">
        <DialogTitle>Reservation wide</DialogTitle>
        <DialogDescription>Choose a reservation option.</DialogDescription>
      </WideDialogContent>
    </Dialog>
    <Dialog>
      <DialogTrigger>Open tall dialog</DialogTrigger>
      <DialogContent>
        <TallContent surface="dialog" />
      </DialogContent>
    </Dialog>
    <Dialog>
      <DialogTrigger>Open tall flush</DialogTrigger>
      <FlushDialogContent>
        <TallContent surface="flush" />
      </FlushDialogContent>
    </Dialog>
    <Dialog>
      <DialogTrigger>Open tall card</DialogTrigger>
      <CardDialogContent closeLabel="Close">
        <TallContent surface="card" />
      </CardDialogContent>
    </Dialog>
    <Dialog>
      <DialogTrigger>Open tall compact</DialogTrigger>
      <DialogSheetContent closeLabel="Close">
        <TallContent surface="compact" />
      </DialogSheetContent>
    </Dialog>
    <Dialog>
      <DialogTrigger>Open tall wide</DialogTrigger>
      <WideDialogContent closeLabel="Close">
        <TallContent surface="wide" />
      </WideDialogContent>
    </Dialog>
    {(["left", "right", "top", "bottom"] as const).map((side) => (
      <Sheet key={side}>
        <SheetTrigger>Open tall {side} sheet</SheetTrigger>
        <SheetContent side={side}>
          <TallContent surface={`${side} sheet`} />
        </SheetContent>
      </Sheet>
    ))}
    <div className="h-400" />
    <Dialog>
      <DialogTrigger>Open tall form</DialogTrigger>
      <DialogContent>
        <DialogTitle>Tall form</DialogTitle>
        <DialogDescription>Choose a reservation option.</DialogDescription>
        <input aria-label="First field" className="h-10 w-full" />
        <input aria-label="Second field" className="h-10 w-full" />
        <div className="h-400" />
        <DialogFooter>
          <Button>Last action</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Sheet>
      <SheetTrigger>Open tall form sheet</SheetTrigger>
      <SheetContent side="bottom">
        <SheetTitle>Tall form sheet</SheetTitle>
        <SheetDescription>Choose a reservation option.</SheetDescription>
        <input aria-label="First field" className="h-10 w-full" />
        <div className="h-400" />
        <Button>Last action</Button>
      </SheetContent>
    </Sheet>
    <Dialog>
      <DialogTrigger>Open long list</DialogTrigger>
      <DialogContent>
        <DialogTitle>Long list</DialogTitle>
        <DialogDescription>Choose a reservation option.</DialogDescription>
        {["one", "two", "three", "four", "five", "six", "seven", "eight"].map(
          (row) => (
            <div key={row}>
              <a className="block h-10" href="#list">
                Row {row}
              </a>
              <Button>Pick {row}</Button>
            </div>
          )
        )}
      </DialogContent>
    </Dialog>
    <Dialog>
      <DialogTrigger>Open long labels</DialogTrigger>
      <DialogContent>
        <DialogTitle>Long labels</DialogTitle>
        <DialogDescription>Choose a reservation option.</DialogDescription>
        <DialogFooter>
          <Button variant="secondary">Keep using the entry pack</Button>
          <Button>Create and send the invoice</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>
);
