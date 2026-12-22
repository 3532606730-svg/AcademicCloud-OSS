import {MAX_MANUSCRIPT_BLOCKS,MAX_MANUSCRIPT_RUNS,manuscriptCellText,validWordReview,type ManuscriptBlockNode,type ManuscriptInlineNode,
  type WordReview,type WordReviewAnchor,type WordReviewRevision} from "./manuscript-types.js";

type Paragraph=Extract<ManuscriptBlockNode,{type:"paragraph"}>;

// A zero-width note at the join could belong to either side. The text offset
// alone cannot reconstruct it. Keep that pair in its original form.
export function canSplitAt(block:ManuscriptBlockNode,at:number) {
  if (block.type!=="paragraph") return false;
  let offset=0;
  for (const run of block.children) {
    if (run.type==="footnote") {
      if (offset===at) return false;
    } else offset+=run.text.length;
  }
  return at<=offset;
}

export function splitRuns(block:Paragraph,at:number) {
  const left:ManuscriptInlineNode[]=[], right:ManuscriptInlineNode[]=[];
  for (const run of block.children) {
    if (run.type==="footnote") (at>0 ? left : right).push(run);
    else {
      if (at<=0) right.push(run);
      else if (at>=run.text.length) left.push(run);
      else {
        left.push({...run,text:run.text.slice(0,at)});
        right.push({...run,text:run.text.slice(at)});
      }
      at-=run.text.length;
    }
  }
  return {left,right};
}

function sameLayout(a:Paragraph,b:Paragraph) {
  return a.align===b.align && a.styleRole===b.styleRole && (a.firstLineIndent!==false)===(b.firstLineIndent!==false)
    && JSON.stringify(a.paragraphFormat)===JSON.stringify(b.paragraphFormat);
}

/** Positions in the two physical paragraphs and the merged reading.
 * At the seam, range ends belong on the left and starts on the right. */
export function wordParagraphPoint(left:string,right:string,cut:number,split:boolean,
    blockId:string,at:number,end:boolean) {
  if (split && blockId===left && (at>cut || at===cut && !end)) return {blockId:right,at:at-cut};
  if (!split && blockId===right) return {blockId:left,at:cut+at};
  return {blockId,at};
}

type Point={blockId:string;context:string;at:number};
type Move=(at:number,end:boolean)=>Point;

// Word stores both physical paragraphs even for a deleted break. Use the
// same endpoint transform in both file directions and for review decisions.
export function reshapeWordParagraphs(blocks:readonly ManuscriptBlockNode[],review:WordReview,
    marks:readonly WordReviewRevision[],split:boolean) {
  const plans=new Map(marks.map(r=>[r.anchor.blockId,r]));
  const result:ManuscriptBlockNode[]=[];
  const moves=new Map<string,Move>();
  for (let i=0;i<blocks.length;i++) {
    const block=blocks[i]!, mark=plans.get(block.id);
    if (!mark) { result.push(block); continue; }
    const rightId=mark.paragraphBreak;
    if (!rightId || block.type!=="paragraph" || moves.has(block.id)) return;
    const cut=mark.anchor.start, text=manuscriptCellText(block.children);
    if (mark.anchor.context!==text || mark.anchor.end!==cut) return;
    if (split) {
      if (!canSplitAt(block,cut)) return;
      const {left,right}=splitRuns(block,cut);
      result.push({...block,children:left},{...block,id:rightId,children:right});
      const before=text.slice(0,cut), after=text.slice(cut);
      moves.set(block.id,(at,end)=>{
        const point=wordParagraphPoint(block.id,rightId,cut,true,block.id,at,end);
        return {...point,context:point.blockId===block.id ? before : after};
      });
    } else {
      const other=blocks[++i];
      if (other?.type!=="paragraph" || other.id!==rightId || cut!==text.length || !sameLayout(block,other)) return;
      const context=text+manuscriptCellText(other.children);
      result.push({...block,children:[...block.children,...other.children]});
      moves.set(block.id,at=>({blockId:block.id,context,at}));
      moves.set(rightId,(at,end)=>({...wordParagraphPoint(block.id,rightId,cut,false,rightId,at,end),context}));
    }
    plans.delete(block.id);
  }
  if (plans.size) return;
  function point(a:WordReviewAnchor,end:boolean) {
    const at=end ? a.end : a.start;
    return moves.get(a.blockId)?.(at,end) ?? {blockId:a.blockId,context:a.context,at};
  }
  const comments=review.comments.map(c=>{
    const {anchor,endAnchor,...meta}=c;
    if (!moves.has(anchor.blockId) && !(endAnchor && moves.has(endAnchor.blockId))) return c;
    const from=point(anchor,false),to=!endAnchor && anchor.start===anchor.end ? from : point(endAnchor ?? anchor,true);
    const head={blockId:from.blockId,context:from.context,start:from.at};
    return from.blockId===to.blockId ? {...meta,anchor:{...head,end:to.at}} :
      {...meta,anchor:{...head,end:head.context.length},endAnchor:{blockId:to.blockId,context:to.context,start:0,end:to.at}};
  });
  const revisions:WordReviewRevision[]=[];
  for (const r of review.revisions) {
    const a=r.anchor;
    const source=r.moveFrom && point(r.moveFrom,false);
    const moved=source ? {...r,moveFrom:{blockId:source.blockId,context:source.context,start:source.at,end:source.at}} : r;
    if (!moves.has(a.blockId)) { revisions.push(moved); continue; }
    const from=point(a,false),to=a.start===a.end ? from : point(a,true);
    if (from.blockId!==to.blockId) return;
    revisions.push({...moved,anchor:{blockId:from.blockId,context:from.context,start:from.at,end:to.at}});
  }
  const wordReview={comments,revisions};
  if (!validWordReview(wordReview,result)) return;
  return {blocks:result,wordReview};
}

export function decideWordParagraphBreak(blocks:readonly ManuscriptBlockNode[],review:WordReview,id:string,accept:boolean) {
  const mark=review.revisions.find(r=>r.id===id);
  if (!mark?.paragraphBreak || !validWordReview(review,blocks)) return;
  const wordReview={...review,revisions:review.revisions.filter(r=>r!==mark)};
  if (accept) return {blocks:[...blocks],wordReview};
  const index=blocks.findIndex(b=>b.id===mark.anchor.blockId);
  const a=blocks[index],b=blocks[index+1];
  if (mark.kind==="delete" ? blocks.length>=MAX_MANUSCRIPT_BLOCKS :
      a?.type!=="paragraph" || b?.type!=="paragraph" || a.children.length+b.children.length>MAX_MANUSCRIPT_RUNS) return;
  return reshapeWordParagraphs(blocks,wordReview,[mark],mark.kind==="delete");
}
