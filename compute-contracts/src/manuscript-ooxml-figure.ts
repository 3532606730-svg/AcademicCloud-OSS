import { imageSize } from "image-size";
import { PNG } from "pngjs";
import { decode } from "jpeg-js";
import {randomUUID} from "node:crypto";
import {XMLParser} from "fast-xml-parser";
import {MAX_MANUSCRIPT_BYTES, validManuscriptFigure, type ManuscriptFigure} from "./manuscript-figure.js";

const drawing="http://schemas.openxmlformats.org/drawingml/2006/";
const relationships="http://schemas.openxmlformats.org/officeDocument/2006/relationships/";
const emu=635; // one twip
const parser=new XMLParser({ignoreAttributes:false,attributeNamePrefix:"@",removeNSPrefix:true,
  parseTagValue:false,parseAttributeValue:false,processEntities:false,trimValues:false});

// DrawingML percentages are thousandths of a percent or explicit percentages.
// Skip ambiguous rectangles entirely. They must never fall back to the full raster.
function sourceInsets(rect:unknown): number[] | undefined {
  if (rect===undefined || rect==="") return [0,0,0,0];
  if (!rect || typeof rect!=="object" || Array.isArray(rect) ||
      Object.keys(rect).some(key=>!/^@[ltrb]$/u.test(key))) return;
  const insets = ["@l","@t","@r","@b"].map(key=>{
    const raw=(rect as Record<string,string>)[key] ?? "0";
    if (/^\d+$/u.test(raw)) return Number(raw);
    if (!/^\d+(?:\.\d{1,3})?%$/u.test(raw)) return NaN;
    return Math.round(Number(raw.slice(0,-1))*1000);
  });
  return insets.every(value=>Number.isInteger(value) && value<100000) ? insets : undefined;
}

function supportedPng(data:Buffer) {
  // Inspect chunk headers, never search the compressed pixels for marker text.
  if (data.length<33 || data.readUInt32BE(8)!==13 || data.toString("latin1",12,16)!=="IHDR" ||
      data[28]!==0 || data.readUInt8(24)>8) return false;
  for (let position=8;position+12<=data.length;) {
    const kind=data.toString("latin1",position+4,position+8);
    if ((position!==8 && kind==="IHDR") || kind==="acTL" || kind==="eXIf") return false;
    position+=12+data.readUInt32BE(position);
    if (kind==="IEND") return position===data.length;
  }
  return false;
}

// Re-encode only the visible pixels. Neither the original file, its metadata nor
// the pixels outside the frame should travel with the manuscript or its exports.
function cropRaster(data:Buffer, png:boolean, insets:number[], reserve:(pixels:number)=>boolean) {
  const {width,height,type,orientation}=imageSize(data);
  if (type!==(png?"png":"jpg") || (orientation && orientation!==1) || !width || !height) return;
  // The synchronous PNG decoder bounds inflation only for non-interlaced images.
  if (png && !supportedPng(data)) return;
  const [left,top,right,bottom]=insets.map((value,i)=>Math.ceil(value*(i%2?height:width)/100000)) as [number,number,number,number];
  const w=width-left-right, h=height-top-bottom;
  if (w<1 || h<1 || !reserve(width*height)) return;
  const image=png ? PNG.sync.read(data) : decode(data,{tolerantDecoding:false,maxMemoryUsageInMB:128,maxResolutionInMP:12});
  if (image.width!==width || image.height!==height || image.data.length!==width*height*4) return;
  const output=new PNG({width:w,height:h});
  for (let y=0;y<h;y++) {
    const start=4*((top+y)*width+left);
    image.data.copy(output.data,4*y*w,start,start+4*w);
  }
  for (let i=0;i<output.data.length;i+=4) if (!output.data[i+3]) output.data.writeUInt32LE(0,i);
  return PNG.sync.write(output);
}

/** Read only embedded raster data from the current package. */
export function wordFigureReader(entries:ReadonlyMap<string,Buffer>,paths:ReadonlyMap<string,string>,decode:(s:string)=>string,onCrop:()=>void) {
  const sources=new Map<string,string>();
  let payload=0, decodedPixels=0;
  const reserve=(pixels:number)=>{
    if (pixels>12_000_000 || decodedPixels+pixels>48_000_000) return false;
    decodedPixels+=pixels;
    return true;
  };
  return (xml:string,align:ManuscriptFigure["align"]):ManuscriptFigure|undefined => {
    const wrapper=parser.parse(xml)?.drawing;
    const frame=wrapper?.inline ?? wrapper?.anchor;
    const pic=frame?.graphic?.graphicData?.pic;
    const fill=pic?.blipFill;
    const props=pic?.spPr;
    const ref=fill?.blip?.["@embed"];
    const insets=sourceInsets(fill?.srcRect);
    if (!ref || fill.blip["@link"] || !insets ||
        props?.custGeom!==undefined || (props?.prstGeom && props.prstGeom["@prst"]!=="rect") ||
        ["1","true","on"].includes(frame?.docPr?.["@hidden"])) return;
    const path=paths.get(ref);
    const data=path && entries.get(path);
    if (!path || !data) return;
    const crop=insets.some(Boolean);
    if (crop && (fill.tile!==undefined || fill.stretch?.fillRect!=="" || !props?.prstGeom ||
        Object.keys(fill.blip).some(key=>!["@embed","@cstate","extLst"].includes(key)) ||
        ["@rot","@flipH","@flipV"].some(key=>props.xfrm?.[key]!==undefined))) return;
    const key=JSON.stringify([path,...insets]);
    let src=sources.get(key);
    if (!src) {
      const png=path.toLowerCase().endsWith(".png");
      const visible=crop ? cropRaster(data,png,insets,reserve) : data;
      if (!visible) return;
      if (4*Math.ceil(visible.length/3)>MAX_MANUSCRIPT_BYTES-payload) throw new RangeError("manuscript_images_too_large");
      src="data:image/"+(crop || png?"png":"jpeg")+";base64,"+visible.toString("base64");
    }
    payload+=src.length;
    if (payload>MAX_MANUSCRIPT_BYTES) throw new RangeError("manuscript_images_too_large");
    const alt=frame.docPr?.["@descr"] ?? pic.nvPicPr?.cNvPr?.["@descr"] ?? frame.docPr?.["@title"] ?? "";
    const block:ManuscriptFigure={type:"figure",id:"blk-"+randomUUID().slice(0,8),src,
      widthTwips:Math.round(Number(frame.extent?.["@cx"])/emu),heightTwips:Math.round(Number(frame.extent?.["@cy"])/emu),
      alt:decode(alt),align,caption:""};
    if (!validManuscriptFigure(block)) return;
    sources.set(key,src);
    if (crop) onCrop();
    return block;
  };
}

/** Document-local relationships can reuse the binary for repeated figures.
 * Each placement still needs a unique Word drawing ID. */
export function wordFigureWriter(escape:(value:string)=>string) {
  let sequence=0;
  const ids=new Map<string,string>();
  const parts:{name:string;data:Buffer}[]=[];
  const types=new Set<string>();
  const rels:string[]=[];
  function render(block:ManuscriptFigure,captionStyle:string,captionRuns:string) {
    if (!validManuscriptFigure(block)) throw new RangeError("invalid_manuscript_figure");
    let id=ids.get(block.src);
    if (!id) {
      const ext=block.src.startsWith("data:image/png;")?"png":"jpeg";
      const file="media/figure"+(parts.length+1)+"."+ext;
      id="rPicture"+(parts.length+1);
      ids.set(block.src,id);
      parts.push({name:"word/"+file,data:Buffer.from(block.src.slice(block.src.indexOf(",")+1),"base64")});
      types.add('<Default Extension="'+ext+'" ContentType="image/'+ext+'"/>');
      rels.push('<Relationship Id="'+id+'" Type="'+relationships+'image" Target="'+file+'"/>');
    }
    const n=++sequence;
    const size=' cx="'+block.widthTwips*emu+'" cy="'+block.heightTwips*emu+'"';
    const label=' id="'+n+'" name="Figure '+n+'" descr="'+escape(block.alt)+'"';
    const align='<w:ind w:firstLine="0"/><w:jc w:val="'+block.align+'"/>';
    const picture='<w:p><w:pPr>'+(block.caption?"<w:keepNext/>":"")+align+'</w:pPr>'+
      '<w:r><w:drawing><wp:inline xmlns:wp="'+drawing+'wordprocessingDrawing" xmlns:a="'+drawing+'main" xmlns:pic="'+drawing+'picture">'+
      '<wp:extent'+size+'/><wp:docPr'+label+'/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>'+
      '<a:graphic><a:graphicData uri="'+drawing+'picture"><pic:pic><pic:nvPicPr><pic:cNvPr'+label+'/><pic:cNvPicPr/></pic:nvPicPr>'+
      '<pic:blipFill><a:blip r:embed="'+id+'"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'+
      '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext'+size+'/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'+
      '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
    return !block.caption ? picture : picture+
      '<w:p><w:pPr><w:pStyle w:val="'+captionStyle+'"/><w:keepNext w:val="0"/>'+align+'</w:pPr>'+
      captionRuns+"</w:p>";
  }
  return {render,parts,rels,types};
}
