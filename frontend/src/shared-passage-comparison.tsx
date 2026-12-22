import { useMemo } from "react";
import type { PassageVersion } from "../../backend/src/contracts/shared-projects.ts";

type Change = {kind:"same"|"removed"|"added";text:string};
const segmenter=new Intl.Segmenter("zh",{granularity:"word"});

/** Match exact segments without normalizing scholarly spelling, punctuation or whitespace. */
export function comparePassageText(before:string,after:string):Change[] {
  const old=Array.from(segmenter.segment(before),s=>s.segment),next=Array.from(segmenter.segment(after),s=>s.segment);
  let prefix=0,oldEnd=old.length,newEnd=next.length;
  while(prefix<oldEnd && prefix<newEnd && old[prefix]===next[prefix])prefix++;
  while(oldEnd>prefix && newEnd>prefix && old[oldEnd-1]===next[newEnd-1]){oldEnd--;newEnd--;}
  const width=newEnd-prefix,height=oldEnd-prefix;
  // One LCS row and one direction bit per cell. Published paragraphs are limited to 4,000 UTF-16 units.
  const lengths=new Uint16Array(width+1),remove=new Uint8Array(Math.ceil(width*height/8));
  for(let i=height-1;i>=0;i--){
    let diagonal=0;
    for(let j=width-1;j>=0;j--){
      const below=lengths[j]!,right=lengths[j+1]!,cell=i*width+j;
      if(old[prefix+i]===next[prefix+j])lengths[j]=1+diagonal;
      else if(below>=right)remove[cell>>3]=remove[cell>>3]!|(1<<(cell%8));
      else lengths[j]=right;
      diagonal=below;
    }
  }
  const changes:Change[]=[];
  function append(kind:Change["kind"],text:string){
    if(!text)return;
    const prior=changes.at(-1);
    if(prior?.kind===kind)prior.text+=text;
    else changes.push({kind,text});
  }
  append("same",old.slice(0,prefix).join(""));
  let i=0,j=0;
  while(i<height || j<width){
    const cell=i*width+j;
    if(i<height && j<width && old[prefix+i]===next[prefix+j]){append("same",old[prefix+i]!);i++;j++;}
    else if(i<height && (j===width || (remove[cell>>3]! & (1<<(cell%8)))!==0))append("removed",old[prefix+i++]!);
    else append("added",next[prefix+j++]!);
  }
  append("same",old.slice(oldEnd).join(""));
  return changes;
}

export function versionByline(v:PassageVersion,zh:boolean){
  const number=v.revision===null?(zh?"来稿":"Draft"):"v"+v.revision;
  return number+" · "+v.author+(v.proposedBy? (zh?" · 原建议来自 ":" · Suggested by ")+v.proposedBy:"");
}
export function PassageComparison({before,after,zh,title}:{before:PassageVersion;after:PassageVersion;zh:boolean;title:string}){
  const delta=useMemo(()=>comparePassageText(before.body,after.body),[before.body,after.body]);
  const changed=delta.some(d=>d.kind!=="same");
  const intervening=before.revision && after.revision ? Math.abs(before.revision-after.revision)-1 : 0;
  return <section className="shared-passage-comparison" aria-label={title}><h4>{title}</h4>
    <div><h5>{zh?"原文":"Before"} · {versionByline(before,zh)}</h5><p>{delta.map((d,i)=>d.kind==="added"?null:
      d.kind==="removed"?<del key={i}>{d.text}</del>:d.text)}</p></div>
    <div><h5>{zh?"改文":"After"} · {versionByline(after,zh)}</h5><p>{delta.map((d,i)=>d.kind==="removed"?null:
      d.kind==="added"?<ins key={i}>{d.text}</ins>:d.text)}</p></div>
    {intervening>0 && <small>{zh?`这两版之间另有 ${intervening} 次修订。`:`${intervening} intervening revision${intervening===1?"":"s"}.`}</small>}
    {!changed && <p>{zh?"两版文字相同。":"The wording is identical."}</p>}
  </section>;
}
