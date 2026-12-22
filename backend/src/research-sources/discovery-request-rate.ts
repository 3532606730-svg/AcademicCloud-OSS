import { ResearchSourceRequestError } from "./ports.js";

/** Discovery requests share one per-process schedule for both archival series. */
export class DiscoveryRequestRate {
  private starts:number[]=[];
  reserve(now:number,deadline:number) {
    this.starts=this.starts.filter(start=>start>now-86_400_000);
    const at=Math.max(now,(this.starts.at(-1)??-Infinity)+1000);
    if(this.starts.length>=3000 || at>=deadline) throw new ResearchSourceRequestError("rate_limited");
    this.starts.push(at);
    return at-now;
  }
}
