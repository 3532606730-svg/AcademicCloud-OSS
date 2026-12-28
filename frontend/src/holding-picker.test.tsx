import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { AcademicCloudApi, LibraryHolding } from "./api.ts";
import { HoldingPicker } from "./holding-picker.tsx";

const available = Array.from({length:101}, (_, index) =>
  ({ file:{id:String(index)}, canonicalTitle:"Title " + index } as LibraryHolding));
const props = { libraryId:"lib", available, zh:false, linked:new Set(["50"]), onPick:vi.fn(async () => {}) };

it("pages through all supplied holdings on legacy clients and resets the cursor for searches", async () => {
  const searchLibraryHoldings = vi.fn(async () => ({results:[], nextCursor:null}));
  render(<HoldingPicker {...props} api={{ searchLibraryHoldings } as unknown as AcademicCloudApi}/>);
  fireEvent.click(await screen.findByText("Next page"));
  expect((await screen.findByText("Title 50")).closest("button")).toBeDisabled();
  fireEvent.click(screen.getByText("Next page"));
  fireEvent.click(await screen.findByText("Title 100"));
  expect(props.onPick).toHaveBeenCalledWith(expect.objectContaining({fileId:"100"}));
  expect(screen.queryByText("Next page")).toBeNull();
  fireEvent.change(screen.getByRole("searchbox"), {target:{value:"abc"}});
  await screen.findByText("No matching documents on this page.");
  expect(searchLibraryHoldings).toHaveBeenCalledWith("lib","abc",expect.anything(),undefined,40);
});

it("continues beyond a partial workspace list with the Library's own cursor", async () => {
  const listLibraryHoldingsSorted = vi.fn().mockResolvedValueOnce({holdings:available.slice(0,1),nextCursor:"server-page"})
    .mockResolvedValueOnce({holdings:available.slice(-1),nextCursor:null});
  render(<HoldingPicker {...props} available={available.slice(0,1)} api={{listLibraryHoldingsSorted} as unknown as AcademicCloudApi}/>);
  fireEvent.click(await screen.findByText("Next page"));
  expect(await screen.findByText("Title 100")).toBeVisible();
  expect(listLibraryHoldingsSorted).toHaveBeenLastCalledWith("lib","newest","server-page",expect.anything());
});
