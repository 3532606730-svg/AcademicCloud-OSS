import { expect, it } from "vitest";
import type { LibraryHolding } from "./api.ts";
import { matchCatalogueTable } from "./catalogue-table.ts";
import { zipStore } from "./ocr-xml-export.ts";

const holdings = (...names: string[]) => names.map((displayName, i) =>
  ({ file: { displayName, id: String(i), mediaType: "application/pdf" } } as LibraryHolding));
const signal = new AbortController().signal;

it("uses explicit filenames first, preserves quoted fields and reports each ambiguous or missing row", async () => {
  const file = new File(['文件名,题名,责任者,出版年,出版社,类型\r\n,A\r\na.pdf,"新,题""名","甲\n乙",1998,社,专著\r\nmissing.pdf,B\r\nb.pdf,\r\n,C\r\n,D\r\n,D'], "表.csv");
  const result = await matchCatalogueTable(file, holdings("A.PDF", "B.pdf", "C.pdf", "c.pdf", "D.pdf"), signal, true);
  expect(result.rows).toEqual([{ row: 3, resourceId: "0", filename: "A.PDF", title: '新,题"名', author: "甲\n乙", year: "1998", publisher: "社", kind: "专著" }]);
  for (const n of [2,5,6,7,8,9]) expect(result.notes.join("\n")).toContain("第 " + n + " 行");
});

it("reads multiple sheets with different headings and local row numbers", async () => {
  const sheet = (values: string[]) => "<worksheet><sheetData>" + values.map(value =>
    '<row><c t="str"><v>' + value + "</v></c></row>").join("") + "</sheetData></worksheet>";
  const parts = {
    "xl/workbook.xml": '<workbook xmlns:r="urn:office"><sheets><sheet name="A" r:id="a"/><sheet name="B" r:id="b"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/><Relationship Id="b" Target="worksheets/b.xml"/></Relationships>',
    "xl/worksheets/a.xml": sheet(["书名", "一"]),
    "xl/worksheets/b.xml": sheet(["Title", "Two", "Three"]),
  };
  const blob = zipStore(Object.entries(parts).map(([name, text]) => ({ name, data: new TextEncoder().encode(text) })), new Date());
  const { rows, notes } = await matchCatalogueTable(new File([blob], "book.xlsx"), holdings("一.pdf", "Two.pdf"), signal, false);
  expect(rows.map(r => [r.title, r.row])).toEqual([["一", 2], ["Two", 2]]);
  expect(notes[0]).toContain("[Sheet B] Row 3");
});

it("matches 3000 TSV records without generating absent fields", async () => {
  const titles = Array.from({length:3000}, (_, i) => "Work " + i);
  const file = new File(["Title\tAuthor\n" + titles.map(t => t + '\t"A\tB"').join("\n")], "books.tsv");
  const { rows, notes } = await matchCatalogueTable(file, holdings(...titles.map(t => t+".pdf")), signal, false);
  expect(rows).toHaveLength(3000);
  expect(notes).toEqual([]);
  expect(rows.at(-1)).toEqual({ row: 3001, title: "Work 2999", author: "A\tB", resourceId: "2999", filename: "Work 2999.pdf" });
});
