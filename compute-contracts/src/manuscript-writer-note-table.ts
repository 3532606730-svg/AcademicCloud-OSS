import { noteCellWidths, type ManuscriptFootnoteBlock, type NoteLabelLink } from "./manuscript-footnote-layout.js";

type NoteTable = Extract<ManuscriptFootnoteBlock, {type:"table"}>;
export interface WriterNoteTables {
  availableTwips: number;
  bodyFontPt: number;
  measureTwips: (text: string, fontPt: number) => number;
  columnar: number;
  linear: number;
  hasNoteLinks: boolean;
}

// Writer's DOCX importer drops the paragraph before a footnote table, then stacks its cells.
// In the disposable print copy, tab stops keep simple rows together and allow long final cells to wrap.
export function writerNoteTableRows(table: NoteTable, widths: readonly number[], fontPt: number, print: WriterNoteTables,
  paragraph: (text: string, properties?: string, block?:ManuscriptFootnoteBlock, index?:number) => string) {
  const total = widths.reduce((sum, width) => sum + width, 0);
  const scale = Math.min(1, print.availableTwips / total);
  const linksByCell = new Map<number, NoteLabelLink[]>();
  for (const link of table.links ?? []) {
    const cell = linksByCell.get(link.paragraph) ?? [];
    cell.push(link);
    linksByCell.set(link.paragraph, cell);
  }
  let index = 0, lineCount = 0;
  const rows = table.rows.map((row,i) => {
    const cells = noteCellWidths(widths,table.columnSpans?.[i]);
    const fields = row.map((cell,column) => {
      const links = linksByCell.get(index++);
      const source = cell[0]!;
      let offset = 0;
      const lines = source.split(/\r\n?|\n/u).map(text => {
        const start = offset;
        offset += text.length;
        offset += source.startsWith("\r\n", offset) ? 2 : 1;
        return {text, start};
      });
      const align = table.tableFormat?.alignments?.[i]?.[column];
      const aligned = align === "right" || align === "center";
      const last = column === row.length - 1;
      // Keep four points between columns. A long final field can wrap at its left stop.
      const fits = (last && !aligned) || lines.every(({text}) =>
        (text ? print.measureTwips(text, fontPt) : 0) + 80 < cells[column]! * scale);
      return {lines, links, align:aligned && fits ? align : "left",
        simple:cell.length === 1 && !source.includes("\t") && (fits || last)};
    });
    const height = Math.max(...fields.map(field => field.lines.length));
    lineCount += height;
    return {fields, cells, height};
  });
  // Limit the expanded print copy to the same row count as a native note table.
  const fits = lineCount <= 2000 && !table.links?.some(link => /[\r\n]/u.test(link.label)) &&
    rows.every(({fields,cells}) => cells[cells.length-1]! * scale >= fontPt * 20 &&
      fields.length === cells.length && fields.every(field => field.simple));
  if (!fits) {
    print.linear++;
    index = 0;
    return table.rows.flatMap(row => row.flatMap(cell => cell.map(text => paragraph(text,"",table,index++)))).join("");
  }
  print.columnar++;
  const right = Math.max(0, Math.round(print.availableTwips - total * scale));
  return rows.map(({fields,cells,height}) => {
    const leadingTab = fields[0]!.align !== "left";
    let start = 0;
    const stops = fields.map(({align},column) => {
      const width = cells[column]! * scale;
      const position = start + (align === "right" ? width - 80 : align === "center" ? width / 2 : 0);
      start += width;
      return column || leadingTab ? `<w:tab w:val="${align}" w:pos="${Math.round(position)}"/>` : "";
    });
    const hanging = fields.at(-1)!.align === "left" ? Math.round(start - cells.at(-1)! * scale) : 0;
    const properties = `<w:tabs>${stops.join("")}</w:tabs><w:spacing w:before="0" w:after="0"/>` +
      `<w:ind w:left="${hanging}" w:hanging="${hanging}" w:right="${right}"/>`;
    // A physical line uses the same stops, including empty fields before a continued heading.
    return Array.from({length:height}, (_,line) => {
      const links: NoteLabelLink[] = [];
      let text = leadingTab ? "\t" : "";
      for (const [column, field] of fields.entries()) {
        if (column) text += "\t";
        const part = field.lines[line];
        if (!part) continue;
        for (const link of field.links ?? []) {
          if (link.offset >= part.start && link.offset < part.start + part.text.length)
            links.push({...link,paragraph:0,offset:text.length + link.offset - part.start});
        }
        text += part.text;
      }
      return paragraph(text, properties, table.links ? {...table,links} : table);
    }).join("");
  }).join("");
}
