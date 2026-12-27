import { fireEvent, render, screen, cleanup } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { useAssistantAttachment } from "./assistant-attachment-input.tsx";
import { zipStore } from "./ocr-xml-export.ts";

function Panel({destination="a"}:{destination?:string}) {
  const attachment=useAssistantAttachment({zh:false,local:false,conversation:"one",owner:"member",request:1,
    destination,model:"synthetic",allowed:true,locked:false,limit:100,notify(){}});
  return <div onDrop={attachment.events.onDrop} data-testid="panel">
    {attachment.button}{attachment.card}<output data-testid="sent">{attachment.contents?.text}</output>
  </div>;
}
afterEach(cleanup);
function select(files:File[]) {
  const input=screen.getByLabelText("Choose assistant attachment");
  expect(input).toHaveAttribute("multiple");
  fireEvent.change(input,{target:{files}});
}
it("packages only readable sources with local basename, preserving CSV records and excluding hidden text",async()=>{
  const view=render(<Panel/>);
  const doc=zipStore([{name:"word/document.xml",data:new TextEncoder().encode(
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>secret</w:t></w:r><w:r><w:t>Chapter</w:t></w:r></w:p></w:body></w:document>')}],new Date());
  select([new File(['a,"b\nc"\r\nd,e'],"C:\\private\\list.csv"),new File(["secret"],"skip.exe"),
    new File(["题名"],"/private/list.csv"),new File([doc],"book.docx")]);
  await screen.findByText("Extracted 3 of 4 files");
  expect(screen.getByText(/skip.exe · Skipped/)).toBeVisible();
  const sent=screen.getByTestId("sent");
  expect(sent.textContent).toBe("");
  fireEvent.click(screen.getByRole("checkbox"));
  expect(sent.textContent).toContain('1,list.csv,csv,1,"a,""b\nc"""\n1,list.csv,csv,2,"d,e"\n3,list.csv,csv,1,题名');
  expect(sent.textContent).toContain("4,book.docx,docx,2,Chapter");
  expect(sent.textContent).not.toMatch(/private|secret|skip.exe/);
  view.rerender(<Panel destination="b"/>);
  expect(sent.textContent).toBe("");
  expect(screen.getByRole("checkbox")).not.toBeChecked();
});
it("stops an in-flight batch and replaces a dropped batch without restoring old consent",async()=>{
  render(<Panel/>);
  const files=[new File(["old"],"old.txt"),new File(["other"],"other.txt")];
  select(files);
  fireEvent.click(screen.getByRole("button",{name:"Stop extraction"}));
  expect(screen.queryByRole("checkbox")).toBeNull();
  fireEvent.drop(screen.getByTestId("panel"),{dataTransfer:{files}});
  fireEvent.click(await screen.findByRole("checkbox"));
  expect(screen.getByTestId("sent").textContent).toContain("old.txt");
  select(files);
  select([new File(["new"],"replacement.txt")]);
  fireEvent.click(await screen.findByRole("checkbox"));
  expect(screen.getByTestId("sent").textContent).toBe("new");
  expect(screen.queryByText(/old.txt/)).toBeNull();
});
it("lists individual errors without enabling a submission when every file was skipped",async()=>{
  render(<Panel/>);
  select([new File([],"empty.txt"),new File(["x"],"unknown.bin")]);
  await screen.findByRole("alert");
  expect(screen.getAllByText(/Skipped ·/)).toHaveLength(2);
  expect(screen.queryByRole("checkbox")).toBeNull();
});
