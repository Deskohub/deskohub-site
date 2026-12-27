import { createRoot } from "react-dom/client";
import { DateInput } from "@/shared/components/date-time/date-input";
import { Button } from "@/shared/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/shared/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/shared/components/ui/dropdown-menu";
import { Input } from "@/shared/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/shared/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
} from "@/shared/components/ui/sheet";
import { ConsentBanner } from "./consent-banner";

const mountPoint = document.getElementById("root");
if (!mountPoint) throw new Error("The consent banner harness root is missing.");

createRoot(mountPoint).render(
  <main className="grid max-w-md gap-4 p-4">
    <DateInput label="Visit date" locale="en-US" name="date" />
    <Input aria-label="Visitor name" />
    <Button type="button">Plain button</Button>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>First item</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <Select>
      <SelectTrigger aria-label="Open select">
        <SelectValue placeholder="Open select" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="first">First option</SelectItem>
      </SelectContent>
    </Select>
    <Dialog>
      <DialogTrigger>Open dialog</DialogTrigger>
      <DialogContent>
        <DialogTitle>Visit dialog</DialogTitle>
        <DialogDescription>Details</DialogDescription>
        <Input aria-label="Visit note" />
      </DialogContent>
    </Dialog>
    <Sheet>
      <SheetTrigger>Open sheet</SheetTrigger>
      <SheetContent side="bottom">
        <SheetTitle>Visit sheet</SheetTitle>
        <SheetDescription>Details</SheetDescription>
      </SheetContent>
    </Sheet>
    <ConsentBanner locale="en-US" revision={7} />
  </main>
);
