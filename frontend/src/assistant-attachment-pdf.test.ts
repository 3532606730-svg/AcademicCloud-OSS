// @vitest-environment node
import { expect, it, vi } from "vitest";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { extractPdfPages } from "./assistant-attachment-pdf.ts";

// Real PDF object graph with one blank page and one invalid compressed stream.
function book(count:number) {
  const kids = Array.from({length:count},(_,i)=> (4+i*2)+" 0 R");
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count "+count+" /Kids [" + kids.join(" ")+"] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  for (let i=1;i<=count;i++) {
    objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F 3 0 R >> >> /Contents "+(objects.length+2)+" 0 R >>");
    const data = i===80 ? "" : i===201 ? "corrupt" : "BT /F 10 Tf 50 700 Td (Record "+i+") Tj ET";
    objects.push("<< /Length "+data.length+(i===201 ? " /Filter /FlateDecode" : "")+" >>\nstream\n"+data+"\nendstream");
  }
  let text="%PDF-1.4\n";
  const offsets=objects.map((object,i)=>{
    const offset=text.length;
    text+=(i+1)+" 0 obj\n"+object+"\nendobj\n";
    return String(offset).padStart(10,"0")+" 00000 n \n";
  });
  const pos=text.length;
  text+="xref\n0 "+(objects.length+1)+"\n0000000000 65535 f \n"+offsets.join("")+"trailer\n<< /Size "+(objects.length+1)+" /Root 1 0 R >>\nstartxref\n"+pos+"\n%%EOF\n";
  return new TextEncoder().encode(text);
}

it("extracts through a blank page and a damaged stream in a 360-page PDF", async()=>{
  const task=getDocument({data:book(360),verbosity:0,stopAtErrors:true});
  try {
    const {text,notes}=await extractPdfPages(await task.promise,new AbortController().signal,false);
    expect(text).toContain("Record 360");
    expect(text.match(/Record /gu)).toHaveLength(358);
    expect(notes.join(" ")).toContain("80");
    expect(notes.join(" ")).toContain("201");
  } finally { await task.destroy(); }
},30000);

it("keeps a partial page on a stalled read, then continues without a whole-document deadline", async()=>{
  vi.useFakeTimers();
  try {
    const document={numPages:3,getPage:async(n:number)=>({
      cleanup(){},streamTextContent(){return new ReadableStream({start(controller) {
        controller.enqueue({items:[{str:"chapter "+n}]});
        if (n!==2) controller.close();
      }});}
    })} as unknown as PDFDocumentProxy;
    const progress=vi.fn();
    const reading=extractPdfPages(document,new AbortController().signal,true,progress);
    await vi.advanceTimersByTimeAsync(1);
    expect(progress.mock.calls).toEqual([[1,3],[2,3]]);
    await vi.advanceTimersByTimeAsync(60_000);
    const {text,notes}=await reading;
    expect(text).toContain("chapter 2");
    expect(text).toContain("chapter 3");
    expect(text.indexOf("chapter 2")).toBeLessThan(text.indexOf("chapter 3"));
    expect(progress).toHaveBeenLastCalledWith(3,3);
    expect(notes.join(" ")).toContain("仅读取部分文字的页 2");
  } finally { vi.useRealTimers(); }
});

it("does not count invisible scan artifacts as readable text",async()=>{
  const doc={numPages:2,getPage:async(n:number)=>({cleanup(){},streamTextContent(){
    return new ReadableStream({start(controller){
      controller.enqueue({items:[{str:n===1?"\u200b\u200e\u0002":"文字"}]});controller.close();
    }});
  }})} as unknown as PDFDocumentProxy;
  const result=await extractPdfPages(doc,new AbortController().signal,false);
  expect(result.text).not.toContain("[Page 1]");
  expect(result.notes[0]).toContain("1 of 2");
  await expect(extractPdfPages({...doc,numPages:1} as PDFDocumentProxy,new AbortController().signal,false)).rejects.toThrow("empty");
});

it("keeps readable glyphs and separates empty, corrupt and partial pages in original page order",async()=>{
  const doc={numPages:9,getPage:async(n:number)=>{
    if (n===3) throw new Error("broken page");
    return {cleanup(){if (n===1) throw new Error("cleanup");},streamTextContent(){
      return new ReadableStream({start(controller){
        controller.enqueue({items:[{str:n===2 ? "left\0right" : n===4 ? " " : "text "+n}]});
        controller.close();
      }});
    }};
  }} as unknown as PDFDocumentProxy;
  const result=await extractPdfPages(doc,new AbortController().signal,false);
  expect(result.text).toContain("left right");
  expect(result.text.match(/\[Page \d+\]/gu)).toEqual([1,2,5,6,7,8,9].map(n=>"[Page "+n+"]"));
  expect(result.notes).toContain("No text on pages 4");
  expect(result.notes).toContain("Unreadable pages 3");
  expect(result.notes).toContain("Partially read pages 2");
});

it("cancels all active streams without starting the remaining pages",async()=>{
  const cancel=vi.fn(), cleanup=vi.fn(), controller=new AbortController();
  const getPage=vi.fn(async()=>({cleanup,streamTextContent:()=>new ReadableStream({cancel})}));
  const reading=extractPdfPages({numPages:500,getPage} as unknown as PDFDocumentProxy,controller.signal,false);
  await new Promise(resolve=>setTimeout(resolve,0));
  controller.abort();
  await expect(reading).rejects.toMatchObject({name:"AbortError"});
  expect(getPage).toHaveBeenCalledTimes(4);
  expect(cancel).toHaveBeenCalledTimes(4);
  expect(cleanup).toHaveBeenCalledTimes(4);
});
