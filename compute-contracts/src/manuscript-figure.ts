import { imageSize } from "image-size";

export const MAX_MANUSCRIPT_BYTES = 8 * 1024 * 1024;

/** A self-contained picture. The revision owns its bytes, never an external
 * URL, local filename or library credential. Dimensions are in Word twips. */
export type ManuscriptFigure = {
  readonly id:string;
  readonly type:"figure";
  readonly src:string;
  readonly widthTwips:number;
  readonly heightTwips:number;
  readonly align:"left" | "center" | "right";
  readonly alt:string;
  readonly captionNumber?: import("./manuscript-caption.js").ManuscriptCaptionNumber;
  readonly caption:string;
}

const dimension = (value:number) => Number.isInteger(value) && value>=1 && value<=31680;
const label = (value:string,limit:number) => typeof value==="string" && value.length<=limit &&
  !/[\u0000-\u001f\ufffe\uffff\p{Cs}]/u.test(value);

export function manuscriptFigureSize(src:string):{width:number;height:number} | undefined {
  if (typeof src!=="string" || src.length>MAX_MANUSCRIPT_BYTES) return;
  const prefix=/^data:image\/(png|jpeg);base64,/u.exec(src);
  if (!prefix) return;
  const encoded=src.slice(prefix[0].length);
  if (encoded.length%4 || /[^A-Za-z0-9+/=]/u.test(encoded)) return;
  try {
    // The same check runs in Chromium and Core. Only hand raster formats
    // to the header reader. Do not decode all pixels during autosave.
    const raw=atob(encoded);
    const png=prefix[1]==="png";
    if (png ? !raw.startsWith("\x89PNG\r\n\x1a\n") || !raw.endsWith("IEND\xaeB\x60\x82")
            : !raw.startsWith("\xff\xd8\xff") || !raw.endsWith("\xff\xd9")) return;
    const bytes=new Uint8Array(raw.length);
    for (let i=0;i<raw.length;i++) bytes[i]=raw.charCodeAt(i);
    const {width,height,type,orientation}=imageSize(bytes);
    if (type!==(png?"png":"jpg") || !(width>0 && height>0) || width*height>64*1024*1024) return;
    return orientation && orientation>=5 && orientation<=8 ? {width:height,height:width} : {width,height};
  } catch { return; }
}

export function validManuscriptFigure(value:unknown):value is ManuscriptFigure {
  if (!value || typeof value!=="object" || Array.isArray(value)) return false;
  const f=value as ManuscriptFigure;
  return Object.keys(f).length===(f.captionNumber===undefined ? 8 : 9) && f.type==="figure" && typeof f.id==="string" && !!f.id &&
    dimension(f.widthTwips) && dimension(f.heightTwips) && ["left","center","right"].includes(f.align) &&
    label(f.alt,500) && label(f.caption,1000) && !!manuscriptFigureSize(f.src);
}

export function resizeManuscriptFigure(block:ManuscriptFigure,widthTwips:number):ManuscriptFigure {
  const heightTwips=Math.max(1,Math.round(widthTwips*block.heightTwips/block.widthTwips));
  if (!dimension(widthTwips) || !dimension(heightTwips)) throw new RangeError("invalid_figure_size");
  return {...block,widthTwips,heightTwips};
}
