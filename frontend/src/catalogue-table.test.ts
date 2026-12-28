import { expect, it } from "vitest";
import { DriveClient, type LibraryHolding } from "./api.ts";
import { matchCatalogueTable } from "./catalogue-table.ts";
import { zipStore } from "./ocr-xml-export.ts";

const holdings = (...names: string[]) => names.map((displayName, i) =>
  ({ file: { displayName, id: String(i), mediaType: "application/pdf" } } as LibraryHolding));
const signal = new AbortController().signal;

it("rejects mismatched sizes or SHA-256 and never treats MD5 as SHA-256", async () => {
  const files = holdings("a.pdf","b.pdf","c.pdf","d.pdf");
  const hash = "a".repeat(64);
  files.forEach(({file},i) => Object.assign(file,{sizeBytes:42,checksumAlgorithm:i===2?"md5":"sha256",checksum:i===1?"b".repeat(64):hash}));
  const text = "文件名,题名,字节数,SHA256\n" + files.map(({file},i)=>[file.displayName,"例",i===0?43:42,hash].join(",")).join("\n");
  const result = await matchCatalogueTable({format:"csv", text, notes:[]},files,signal,true);
  expect(result.rows.map(row=>row.resourceId)).toEqual(["2","3"]);
  expect([...result.verified]).toEqual(["3"]);
  expect(result.notes).toEqual(["第 2 行 · 字节数无效或与馆藏不符","第 3 行 · SHA-256 无效或与馆藏不符"]);
});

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

it("keeps a partial citation but never drops an unreadable identity check", async () => {
  const text="文件名,题名,刊名,年,字节数\na.pdf,甲,期刊,【公式无缓存值】,42\nb.pdf,乙,期刊,2018,【单元格无法读取】";
  const files=holdings("a.pdf","b.pdf");
  files.forEach(({file})=>Object.assign(file,{sizeBytes:42}));
  const {rows,notes}=await matchCatalogueTable({text,format:"csv",notes:[]},files,signal,true);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({title:"甲",journal:"期刊",reviewNote:expect.stringContaining("年")});
  expect(rows[0]?.year).toBeUndefined();
  expect(notes[1]).toMatch(/第 3 行.*字节数/);
});

it("uses a narrow catalogue page for matching, falling back only on a legacy query rejection",async()=>{
  const paths:string[]=[];
  let status=200;
  const client=new DriveClient({fetcher:async(url,init)=>{
    paths.push(String(url));
    expect(init?.cache).toEqual("no-store");
    if (status!==200 && String(url).includes("table=1")) return Response.json({error:"invalid_input"},{status});
    return Response.json({entries:[],nextCursor:null});
  }});
  await client.catalogueMatchPage("library",null);
  expect(paths).toHaveLength(1);
  expect(paths[0]).toContain("table=1");
  status=400;
  await client.catalogueMatchPage("library","abc");
  expect(paths).toHaveLength(3);
  expect(paths[2]).toContain("limit=100&cursor=abc");
  status=403;
  await expect(client.catalogueMatchPage("library","def")).rejects.toMatchObject({status:403});
  expect(paths).toHaveLength(4);
});
