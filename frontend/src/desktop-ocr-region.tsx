import { useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { validReaderOcrRegion, type ReaderOcrRegion } from "@academiccloud/compute-contracts";
import { recognizedFrameStyle } from "./shared-reader-text.ts";

export interface ReaderRegionFrame {
  viewport: { width: number; height: number; rotation: number };
  pdfPage: { rotate: number };
  sheet: HTMLDivElement;
}
type Point = [number, number];

function originalPoint(event: PointerEvent<HTMLDivElement>, turn: number): Point {
  const rect = event.currentTarget.getBoundingClientRect();
  const u = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  const v = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
  const [x,y] = turn === 90 ? [v,1-u] : turn === 180 ? [1-u,1-v] : turn === 270 ? [1-v,u] : [u,v];
  return [Math.round(x*10000), Math.round(y*10000)];
}

function rectangle(a: Point, b: Point): ReaderOcrRegion {
  return [Math.min(a[0],b[0]), Math.min(a[1],b[1]), Math.max(a[0],b[0]), Math.max(a[1],b[1])];
}

// A narrow printed column can have blank strokes within a character. Require
// repeated gaps at one consistent pitch, with ink inside every proposed cell.
export function columnCells(rows:Uint32Array,width:number) {
  const height=rows.length;
  if (width<10 || height<2.4*width) return;
  const maxCells=Math.min(32,Math.floor(height/(width*.65)));
  const minCells=Math.max(3,Math.ceil(height/(width*1.2)));
  let match:number|undefined;
  for (let cells=minCells; cells<=maxCells; cells++) {
    const pitch=height/cells;
    let valid=true;
    for (let index=0; index<cells; index++) {
      const start=index*pitch;
      const middle=rows.subarray(Math.floor(start+pitch*.2),Math.ceil(start+pitch*.8));
      if (!middle.some(ink=>ink>=width*.18)) {valid=false;break;}
      if (!index) continue;
      const gap=rows.subarray(Math.floor(start-pitch*.12),Math.ceil(start+pitch*.12));
      if (!gap.some(ink=>ink<=width*.06)) {valid=false;break;}
    }
    if (!valid) continue;
    if (match) return;
    match=cells;
  }
  return match;
}

function selectColumn(frame:ReaderRegionFrame,turn:number,area:ReaderOcrRegion):ReaderOcrRegion {
  const canvas=frame.sheet.querySelector("canvas");
  if (!canvas) return area;
  const rotated=turn===90 || turn===270;
  const w=rotated ? canvas.height : canvas.width, h=rotated ? canvas.width : canvas.height;
  const left=Math.floor(w*area[0]/10000),top=Math.floor(h*area[1]/10000);
  const width=Math.ceil(w*area[2]/10000)-left,height=Math.ceil(h*area[3]/10000)-top;
  if (width<10 || height<2.4*width || height>40*width || width*height>1_000_000) return area;
  const crop=document.createElement("canvas");
  crop.width=width; crop.height=height;
  const context=crop.getContext("2d");
  if (!context) return area;
  context.translate(-left,-top);
  if (turn===90 || turn===180) context.translate(0,h);
  if (turn===180 || turn===270) context.translate(w,0);
  context.rotate(-turn*Math.PI/180);
  context.drawImage(canvas,0,0);
  const pixels=context.getImageData(0,0,width,height).data;
  const rows=new Uint32Array(height);
  for (let y=0; y<height; y++) {
    let ink=0;
    for (let x=0; x<width; x++) if (pixels[(y*width+x)*4+1]!<165) ink++;
    rows[y]=ink;
  }
  const cells=columnCells(rows,width);
  return cells ? [area[0],area[1],area[2],area[3],cells] : area;
}

export function RegionMark({frame, shown}: {frame:ReaderRegionFrame | null | undefined; shown:ReaderOcrRegion | undefined}) {
  const turn = frame ? (frame.viewport.rotation - frame.pdfPage.rotate + 360) % 360 : 0;
  const style = frame && recognizedFrameStyle({}, frame.viewport.width, frame.viewport.height, turn);
  return frame && style && shown && createPortal(<div className="pdf-reader__ocr-location" aria-hidden="true" style={style}>
      <span className="pdf-reader__region-mark" style={{left:shown[0]/100+"%",top:shown[1]/100+"%",width:(shown[2]-shown[0])/100+"%",height:(shown[3]-shown[1])/100+"%"}}/>
    </div>,frame.sheet);
}

export function ReaderRegionSelector({ frame, region, saved, onChange, disabled, zh }: {
  frame: ReaderRegionFrame | null | undefined; region: ReaderOcrRegion | undefined; saved: ReaderOcrRegion[];
  onChange: (region?: ReaderOcrRegion) => void; disabled: boolean; zh: boolean;
}) {
  const [drawing,setDrawing] = useState(false);
  const [drag,setDrag] = useState<{ sheet: HTMLElement; turn: number; id: number; start: Point; current: Point }>();
  const turn = frame ? (frame.viewport.rotation - frame.pdfPage.rotate + 360) % 360 : 0;
  const active = drag && frame && drag.sheet === frame.sheet && turn === drag.turn ? drag : null;
  const shown = active ? rectangle(active.start,active.current) : region;
  const choices = region && !saved.some(item => item.join() === region.join()) ? [...saved, region] : saved;
  return <div className="pdf-reader__panel pdf-reader__ocr-region-controls">
    {choices.length > 0 && <label>{zh ? "校读范围" : "Reading area"} <select disabled={disabled} value={region?.join() ?? ""} onChange={e => {
      setDrag(undefined); setDrawing(false); onChange(choices.find(item => item.join() === e.target.value));
    }}>
      <option value="">{zh ? "整页" : "Whole page"}</option>
      {choices.map((item,i) => <option key={item.join()} value={item.join()}>{zh ? "区域" : "Area"} {i+1}{item[4] && (zh ? ` · ${item[4]} 格` : ` · ${item[4]} cells`)}</option>)}
    </select></label>}
    {region && <label>{zh ? "竖栏等距字格" : "Evenly spaced vertical cells"} <select disabled={disabled} value={region[4] ?? ""} onChange={event=>{
      const [left,top,right,bottom]=region;
      onChange(event.target.value ? [left,top,right,bottom,Number(event.target.value)] : [left,top,right,bottom]);
    }}><option value="">{zh ? "按原样识别" : "Read area as drawn"}</option>
      {Array.from({length:31},(_,i)=>i+2).map(n=><option key={n} value={n}>{zh ? `从上到下 ${n} 格` : `${n} cells, top to bottom`}</option>)}
    </select></label>}
    <button type="button" disabled={!frame || disabled} aria-pressed={drawing} onClick={() => {setDrag(undefined); setDrawing(!drawing);}}>
      {drawing ? (zh ? "取消框选" : "Cancel area selection") : (zh ? "在原页框选一栏或区域" : "Select a column or area on the original")}</button>
    {drawing && <p role="status">{zh ? "在原页上拖出矩形。" : "Drag a rectangle on the original page."}</p>}
    <RegionMark frame={frame} shown={shown}/>
    {frame && drawing && !disabled && createPortal(<div className="pdf-reader__ocr-region-picker" onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary) return;
      event.preventDefault(); event.stopPropagation(); event.currentTarget.setPointerCapture(event.pointerId);
      const start = originalPoint(event,turn);
      setDrag({ sheet:frame.sheet, turn, id:event.pointerId, start, current:start });
    }} onPointerMove={event => {
      if (active && active.id === event.pointerId) setDrag({...active,current:originalPoint(event,turn)});
    }} onPointerCancel={() => setDrag(undefined)} onPointerUp={event => {
      if (!active || active.id !== event.pointerId) return;
      const selection = rectangle(active.start, originalPoint(event,turn));
      setDrag(undefined);
      if (validReaderOcrRegion(selection)) { onChange(selectColumn(frame,turn,selection)); setDrawing(false); }
    }}/>,frame.sheet)}
  </div>;
}
