import { XMLParser, XMLValidator } from "fast-xml-parser";
import { ResearchSourceRequestError } from "./ports.js";

interface MarcValue { "#text"?:string; "@_code"?:string; "@_tag"?:string }
interface Field { "@_tag":string; subfield?:MarcValue | MarcValue[] }
export interface MarcRecord { "@_xmlns"?:string; controlfield?:MarcValue|MarcValue[]; datafield?:Field|Field[] }
export const list = <T>(value:T | T[] | undefined):T[]=>Array.isArray(value)?value:value===undefined?[]:[value];
export function values(field:Field|undefined,code:string) {
  return list(field?.subfield).filter(s=>s?.["@_code"]===code && typeof s["#text"]==="string")
    .map(s=>s["#text"]!.replace(/[\u0000-\u001f\u007f-\u009f\s]+/gu," ").trim().slice(0,1000)).filter(Boolean);
}
export function vernacular(fields:Field[],tag:string) {
  const original=fields.filter(f=>f["@_tag"]==="880" && values(f,"6").some(v=>v.startsWith(tag+"-")));
  return original.length?original:fields.filter(f=>f["@_tag"]===tag);
}
export function display(value:string|undefined) { return value?.replace(/\s+[/;:,=]$|[.,]$/u,"").trim() || null; }

const parser = new XMLParser({ignoreAttributes:false,parseTagValue:false,maxNestedTags:48});
export function parseMarcXml(body:Buffer) {
  try {
    if (body.length > 1024*1024) throw Error();
    const xml = new TextDecoder("utf-8",{fatal:true}).decode(body);
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml) || XMLValidator.validate(xml)!==true) throw Error();
    return parser.parse(xml);
  } catch { throw new ResearchSourceRequestError("invalid_response"); }
}
