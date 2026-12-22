import { wordReviewSurroundings } from "@academiccloud/compute-contracts/manuscript-types";

export function ReviewContext({left,right,children}:{left:string;right:string;children:React.ReactNode}) {
  const {prefix,suffix}=wordReviewSurroundings(left,right);
  return <span style={{whiteSpace:"pre-wrap"}}>{prefix}<mark className="word-review-mark">{children}</mark>{suffix}</span>;
}

export function WordReviewPosition({value,start,zh}:{value:string;start:number;zh:boolean}) {
  return <ReviewContext left={value.slice(0,start)} right={value.slice(start)}>{zh ? "〔此处〕" : "[Here]"}</ReviewContext>;
}
