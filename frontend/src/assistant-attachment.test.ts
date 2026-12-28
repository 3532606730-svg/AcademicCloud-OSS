import { expect, it } from "vitest";
import { extractAttachment } from "./assistant-attachment.ts";
import { zipStore } from "./ocr-xml-export.ts";
const read = (file: File | string) => extractAttachment(file, new AbortController().signal);
const encoder = new TextEncoder();
function office(name: string, parts: Record<string,string>) {
  const blob = zipStore(Object.entries(parts).map(([name, text]) => ({ name, data: encoder.encode(text) })), new Date());
  return new File([blob], name);
}
function book(rows: string) {
  return office("题录.xlsx", {
    "xl/workbook.xml": '<workbook xmlns:r="urn:office"><sheets><sheet name="题录" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/sharedStrings.xml": '<sst><si><t>作者,"姓名"</t></si></sst>',
    "xl/worksheets/sheet1.xml": '<worksheet><sheetData>' + rows + '</sheetData></worksheet>',
  });
}
it("converts 3000 XLSX records, including empty columns, quoted strings and embedded line breaks", async () => {
  const rows = Array.from({length:3000}, (_,i) => '<row><c r="A1" t="s"><v>0</v></c><c r="C1" t="inlineStr"><is><t>题名\n' + i + '</t></is></c></row>');
  const result = await read(book(rows.join("")));
  expect(result.format).toBe("xlsx");
  expect(result.text).toBe(rows.map((_,i) => '"作者,""姓名""",,"题名\n' + i + '"').join("\n"));
}, 30000);
it("handles Chinese encodings and preserves oversized text without truncating", async () => {
  await expect(read(new File([new Uint8Array([0xd6,0xd0,0xce,0xc4])],"a.csv"))).resolves.toEqual({format:"csv", text:"中文"});
  await expect(read(new File([new Uint8Array([255,254,0x2d,0x4e])],"a.tsv"))).resolves.toEqual({format:"tsv",text:"中"});
  expect((await read("书".repeat(3000000))).text).toHaveLength(3000000);
  await expect(read(new File(["abc"],"a.exe"))).rejects.toThrow("format");
});
it("extracts DOCX body text without interpreting links", async () => {
  const file = office("a.docx", {"word/document.xml": '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>书目</w:t></w:r></w:p></w:body></w:document>'});
  expect(await read(file)).toEqual({format:"docx",text:"书目"});
});
it("reads visible cells across worksheets, preserving cached results and skipping a broken sheet", async()=>{
  const file=office("多表.xlsx",{
    "xl/workbook.xml":'<workbook xmlns:r="urn:o"><sheets><sheet name="A,B" r:id="r1"/><sheet state="veryHidden" name="secret" r:id="r2"/><sheet name="Bad" r:id="r3"/><sheet name="D" r:id="r4"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels":'<Relationships>'+[1,2,3,4].map(i=>'<Relationship Id="r'+i+'" Target="worksheets/sheet'+i+'.xml"/>').join("")+'</Relationships>',
    "xl/worksheets/sheet1.xml":'<worksheet><cols><col min="2" max="2" hidden="1"/></cols><sheetData><row hidden="1"><c t="str"><v>secret</v></c></row><row><c r="A2"><f>secret()</f><v>42</v></c><c r="B2"><v>secret</v></c><c r="C2"><f>secret()</f></c></row></sheetData></worksheet>',
    "xl/worksheets/sheet2.xml":'<worksheet><row><c><v>secret</v></c></row></worksheet>',
    "xl/worksheets/sheet3.xml":'<worksheet><bad>',
    "xl/worksheets/sheet4.xml":'<worksheet><sheetData><row><c t="inlineStr"><is><t>最后一表</t></is></c></row></sheetData></worksheet>',
  });
  const {text}=await read(file);
  expect(text).not.toContain("secret");
  expect(text).toContain("隐藏行 1 行、隐藏列 1 列");
  expect(text).toContain("跳过隐藏工作表 1");
  expect(text).toContain("工作表 Bad 读取失败");
  expect(text).toContain('"[工作表 A,B]"\n42,,【公式无缓存值】');
  expect(text).toContain("最后一表");
});
it("reads relative and non-ASCII worksheet names without including external or hidden sheets",async()=>{
  const names=["./worksheets/one.xml","/xl/worksheets/卷二.xml","worksheets/hidden.xml","worksheets/external.xml"];
  const file=office("multi.xlsx",{
    "xl/workbook.xml":'<workbook xmlns:r="urn:r"><sheets>'+names.map((_,i)=>'<sheet name="S'+i+'" r:id="r'+i+'" '+(i===2?'state="hidden"':'')+'/>').join("")+'</sheets></workbook>',
    "xl/_rels/workbook.xml.rels":"<Relationships>"+names.map((target,i)=>'<Relationship Id="r'+i+'" Target="'+target+'" '+(i===3?'TargetMode="External"':'')+'/>').join("")+"</Relationships>",
    ...Object.fromEntries(["one","卷二","hidden","external"].map(label=>["xl/worksheets/"+label+".xml",'<worksheet><row><c t="str"><v>'+label+'</v></c></row></worksheet>'])),
  });
  const {text}=await read(file);
  expect(text).toContain("one");
  expect(text).toContain("卷二");
  expect(text).not.toMatch(/hidden|external/u);
});

it("reads large DOCX body text without sending hidden or deleted runs",async()=>{
  const file=office("large.docx",{"word/document.xml":'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>secret</w:t></w:r><w:del><w:r><w:t>secret</w:t></w:r></w:del></w:p>' +
    '<w:p><w:r><w:t>大文稿</w:t></w:r></w:p>'.repeat(14000)+'</w:body></w:document>'});
  const {text}=await read(file);
  expect(text).not.toContain("secret");
  expect(text.match(/大文稿/gu)).toHaveLength(14000);
},30000);
