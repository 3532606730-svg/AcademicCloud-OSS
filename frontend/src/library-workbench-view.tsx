import { useEffect, useState } from "react";
import { LibraryWorkbenchTable, validateVisibleColumns, validateWorkbenchColumnWidths, type LibraryWorkbenchTableProps } from "./library-workbench-table.tsx";
import { readViewPreference } from "./view-context.ts";

type Props = Omit<LibraryWorkbenchTableProps, "initialColumnWidths" | "onColumnWidthsChange" | "initialVisibleColumns" | "onVisibleColumnsChange"> & { accountId: string };

/** Each account keeps its own catalogue layout for each Library on this device. */
export function LibraryWorkbenchView(props: Props) {
  return <ScopedLibraryTable key={JSON.stringify([props.accountId, props.library.id])} {...props} />;
}

function ScopedLibraryTable({ accountId, ...props }: Props) {
  const storageKey = "academiccloud.catalogue-layout.v1:" + JSON.stringify([accountId, props.library.id]);
  const [initial] = useState(() => {
    let saved: { widths?: unknown; columns?: unknown } | null = null;
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw && raw.length < 2048) saved = JSON.parse(raw);
    } catch { /* The table can still use its previous session layout. */ }
    const legacy = readViewPreference<unknown>(accountId, `workbench-columns:${props.library.id}`, null);
    return { layout: { widths: validateWorkbenchColumnWidths(saved?.widths ?? legacy), columns: validateVisibleColumns(saved?.columns) },
      migrate: !saved && legacy !== null };
  });
  const [layout, setLayout] = useState(initial.layout);
  useEffect(() => {
    if (initial.migrate) {
      try { localStorage.setItem(storageKey, JSON.stringify(initial.layout)); } catch { /* Existing session storage remains available. */ }
    }
  }, [initial, storageKey]);
  function save(next: typeof layout) {
    setLayout(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* The current session remains usable. */ }
  }
  return <LibraryWorkbenchTable {...props} initialColumnWidths={layout.widths} initialVisibleColumns={layout.columns}
    onColumnWidthsChange={widths => save({ ...layout, widths })} onVisibleColumnsChange={columns => save({ ...layout, columns })} />;
}
