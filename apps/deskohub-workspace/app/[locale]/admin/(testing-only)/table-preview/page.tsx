"use client";

import { useState } from "react";
import { AdministrationDataTable } from "@/features/administration/components";
import { Button } from "@/shared/components/ui/button";

const desks = [{ id: "desk-1", name: "Desk 1" }];
const getDeskId = (desk: (typeof desks)[number]) => desk.id;

export default function AdministrationTablePreviewPage() {
  const [reserved, setReserved] = useState(false);

  return (
    <main>
      <Button onClick={() => setReserved(true)} type="button">
        Reserve desk
      </Button>
      <AdministrationDataTable
        ariaLabel="Desks"
        columns={[
          { accessorKey: "name", header: "Desk" },
          {
            id: "status",
            header: "Status",
            cell: () => (reserved ? "Reserved" : "Available"),
          },
        ]}
        data={desks}
        getRowId={getDeskId}
      />
    </main>
  );
}
