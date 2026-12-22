import { createRequire } from "node:module";
interface XmlAttribute { local: string; uri: string; value: string }
interface XmlTag { name: string; local: string; uri: string; attributes: Record<string, XmlAttribute> }
interface XmlParser {
  onerror: (error: Error) => void;
  ondoctype: (value: string) => void;
  onopentag: (tag: XmlTag) => void;
  onclosetag: (name: string) => void;
  ontext: (text: string) => void;
  oncdata: (text: string) => void;
  write(text: string): XmlParser;
  close(): XmlParser;
}
// sax is an existing pinned production dependency. Its strict parser never loads DTDs or external entities.
const sax = createRequire(import.meta.url)("sax") as { parser(strict: boolean, options: { xmlns: boolean; strictEntities: boolean }): XmlParser };

export function strictXmlParser() { return sax.parser(true, { xmlns: true, strictEntities: true }); }
