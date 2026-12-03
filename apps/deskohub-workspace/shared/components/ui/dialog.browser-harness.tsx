import { createRoot } from "react-dom/client";
import { Button } from "./button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "./dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from "./sheet";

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
          Rename
        </Button>
      </DialogTrigger>
    </Dialog>
    <Dialog>
      <DialogTrigger asChild loading>
        <Button data-test-id="loading-trigger" size="sm">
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
    <Sheet>
      <SheetTrigger>Open sheet</SheetTrigger>
      <SheetContent locale="en-US">
        <SheetTitle>Reservation sheet</SheetTitle>
        <SheetDescription>Choose a reservation option.</SheetDescription>
      </SheetContent>
    </Sheet>
  </>
);
