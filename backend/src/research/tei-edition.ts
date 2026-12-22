import { strictXmlParser } from "../platform/strict-xml.js";
import type { CollationNote } from "./classical-tei-service.js";

const TEI = "http://www.tei-c.org/ns/1.0";
const CBETA = "http://www.cbeta.org/ns/1.0";
type Node = { name: string; ns: string; attrs: Record<string, string>; content: (Node | string)[] };
type Version = "base" | "edited";
const invalid = (): never => { throw new Error("invalid_input"); };
const children = (n: Node) => n.content.filter((child): child is Node => typeof child !== "string");
const direct = (n: Node, name: string) => children(n).filter(c => c.ns === TEI && c.name === name);
function* descendants(n: Node, name: string): Generator<Node> {
  for (const child of children(n)) {
    if (child.ns === TEI && child.name === name) yield child;
    yield* descendants(child, name);
  }
}

function documentRoot(xml: string): Node {
  if (typeof xml !== "string" || !xml.length || xml.length > 524288) return invalid();
  const parser = strictXmlParser();
  const stack: Node[] = [];
  const roots: Node[] = [];
  let count = 0;
  parser.onerror = parser.ondoctype = invalid;
  parser.onopentag = tag => {
    if (++count > 50000 || stack.length >= 64 || Object.keys(tag.attributes).length > 64) return invalid();
    const node: Node = { name: tag.local, ns: tag.uri, attrs: Object.create(null), content: [] };
    for (const [name, attr] of Object.entries(tag.attributes)) node.attrs[name] = attr.value;
    if (stack.length) stack[stack.length - 1]!.content.push(node);
    else roots.push(node);
    stack.push(node);
  };
  parser.onclosetag = () => { stack.pop(); };
  parser.ontext = parser.oncdata = text => {
    if (stack.length) stack[stack.length - 1]!.content.push(text);
    else if (text.trim()) invalid();
  };
  parser.write(xml).close();
  const root = roots[0];
  if (roots.length !== 1 || root?.ns !== TEI || root.name !== "TEI") return invalid();
  return root;
}

const blocks = new Set(["p", "l", "head", "byline", "ab", "item", "jhead"]);
function content(n: Node, version: Version): string {
  return n.content.map(c => typeof c === "string" ? (/^[ \t\r\n]*\n[ \t\r\n]*$/u.test(c) ? "" : c) : render(c, version)).join("");
}
function render(n: Node, version: Version): string {
  if (n.ns !== TEI && n.ns !== CBETA) return "";
  if (n.ns === CBETA && ["mulu", "docNumber"].includes(n.name)) return "";
  if (n.ns === TEI) {
    if (["rdg", "note", "listApp", "standOff", "fw"].includes(n.name) || n.attrs.type === "apparatus") return "";
    if (n.name === "lb" || n.name === "pb") return "\n";
    if (n.name === "gap") return "[…]";
    if (n.name === "space") return n.attrs.quantity === "0" ? "" : " ";
    if (n.name === "g") return content(n, version) || (n.attrs.ref ? "[" + n.attrs.ref + "]" : "[…]");
    if (n.name === "app") {
      const lemma = direct(n, "lem")[0];
      return lemma ? content(lemma, version) : "";
    }
    if (n.name === "choice") {
      const order = version === "base" ? ["orig", "sic", "abbr", "reg", "corr", "expan"] : ["reg", "corr", "expan", "orig", "sic", "abbr"];
      for (const name of order) { const selected = direct(n, name)[0]; if (selected) return content(selected, version); }
      return "";
    }
  }
  const value = content(n, version);
  return blocks.has(n.name) ? "\n" + value + "\n" : value;
}
const clean = (s: string) => s.replace(/[ \t]*\n[ \t]*/gu, "\n").replace(/\n{2,}/gu, "\n").trim();

// A line number belongs to the text's own numbering system. Only report it when
// the apparatus start actually resolves to a unique body anchor in one edition.
function sourceLines(body: Node) {
  type Line = NonNullable<CollationNote["startLine"]>;
  const locations = new Map<string, Line | null>();
  let line: Line | null = null;
  const editions = new Set<string>();
  function visit(node: Node) {
    if (node.ns !== TEI && node.ns !== CBETA) return;
    if (["note", "rdg", "rdgGrp", "listApp", "standOff", "mulu"].includes(node.name) || node.attrs.type === "apparatus") return;
    if (node.ns === TEI && node.name === "pb") line = null;
    if (node.ns === TEI && node.name === "lb") {
      const label = node.attrs.n, edition = node.attrs.ed;
      editions.add(edition || "");
      line = label ? { label, ...(edition ? { edition } : {}) } : null;
    }
    if (node.ns === TEI && node.name === "anchor" && node.attrs["xml:id"]) {
      const local = "#" + node.attrs["xml:id"];
      locations.set(local, locations.has(local) ? null : line);
    }
    for (const child of children(node)) visit(child);
  }
  visit(body);
  return editions.size === 1 ? locations : new Map<string, Line | null>();
}

export function parseTeiP5Xml(xml: string) {
  const root = documentRoot(xml);
  const header = direct(root, "teiHeader")[0], text = direct(root, "text")[0];
  const file = header && direct(header, "fileDesc")[0], stmt = file && direct(file, "titleStmt")[0];
  const titles = stmt ? direct(stmt, "title") : [];
  const preferred = titles.find(n => n.attrs.type === "main" && n.attrs.level !== "s")
    ?? titles.find(n => n.attrs.level === "m" || n.attrs.level === "a") ?? titles.find(n => n.attrs.level !== "s");
  const title = preferred && clean(content(preferred, "edited"));
  const body = text && direct(text, "body")[0];
  if (!text || !body || !title || title.length > 300) return invalid();
  const versions = direct(body, "div").filter(n => n.attrs.type === "transcription");
  const edition = versions.find(n => n.attrs.subtype === "edited") ?? versions.find(n => !n.attrs.subtype);
  const diplomatic = versions.find(n => n.attrs.subtype === "diplomatic");
  const baseText = clean(content(diplomatic ?? edition ?? body, "base"));
  const punctuatedText = clean(content(edition ?? diplomatic ?? body, "edited"));
  if (baseText.length > 262144 || punctuatedText.length > 262144) return invalid();
  const witnesses = new Map<string, string>();
  if (header) for (const w of descendants(header, "witness")) {
    const id = w.attrs["xml:id"];
    if (id) witnesses.set("#" + id, clean(content(w, "edited")));
  }
  const collationNotes: CollationNote[] = [];
  const lines = sourceLines(body);
  for (const area of [body, ...direct(text, "back"), ...direct(root, "standOff")]) {
    for (const app of descendants(area, "app")) {
      const lem = direct(app, "lem")[0];
      const lemma = lem ? clean(content(lem, "base")) : "";
      const startLine = lines.get(app.attrs.from || "");
      const note = direct(app, "note").map(n => clean(content(n, "edited"))).filter(Boolean).join("\n");
      function collect(parent: Node, inheritedWit: string) {
        for (const rdg of children(parent)) {
          if (rdg.ns !== TEI) continue;
          const wit = rdg.attrs.wit ?? inheritedWit;
          if (rdg.name === "rdgGrp") { collect(rdg, wit); continue; }
          if (rdg.name !== "rdg") continue;
          const witness = wit.split(/\s+/u).filter(Boolean).map(id => witnesses.get(id) || id.replace(/^#/u, "")).join(" ");
          collationNotes.push({ lemma, reading: clean(content(rdg, "edited")), witness,
            ...(note ? { note } : {}), ...(startLine ? { startLine } : {}),
            ...(app.attrs.from ? { from: app.attrs.from } : {}), ...(app.attrs.to ? { to: app.attrs.to } : {}) });
          if (collationNotes.length > 500) invalid();
        }
      }
      collect(app, "");
    }
  }
  const layoutDirection: "horizontal" | "vertical" = text.attrs.rend === "horizontal" ? "horizontal" : "vertical";
  return { title, baseText, punctuatedText, collationNotes, layoutDirection };
}
