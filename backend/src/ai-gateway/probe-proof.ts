import type { AiProbeCapability, AiProbeProof } from "./probe-contracts.js";

const boundedCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 256;
const keys = (p: Record<string, unknown>) => Object.keys(p).sort().join(",");
/** Embedding probes accept 16..8192 dimensions; anything else is not a usable vector. */
export const AI_EMBEDDING_DIMENSIONS = { min: 16, max: 8192 } as const;

/** Project exact controlled fields. Invalid persisted/provider data is never a proof. */
export function parseAiProbeProof(value: unknown): AiProbeProof | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const p = value as Record<string, unknown>;
  if (p.kind === "stream" && keys(p) === "completed,deltaArrivalBatches,deltaEventCount,earlyContent,kind"
    && boundedCount(p.deltaEventCount) && boundedCount(p.deltaArrivalBatches) && p.deltaArrivalBatches <= p.deltaEventCount
    && typeof p.earlyContent === "boolean" && typeof p.completed === "boolean") {
    return { kind: "stream", deltaEventCount: p.deltaEventCount, deltaArrivalBatches: p.deltaArrivalBatches,
      earlyContent: p.earlyContent, completed: p.completed };
  }
  if (p.kind === "tools" && keys(p) === "executed,fixedCallMatched,kind"
    && typeof p.fixedCallMatched === "boolean" && p.executed === false) {
    return { kind: "tools", fixedCallMatched: p.fixedCallMatched, executed: false };
  }
  if (p.kind === "embedding" && keys(p) === "consistent,dimensions,distinct,kind"
    && typeof p.dimensions === "number" && Number.isSafeInteger(p.dimensions) && p.dimensions >= 1 && p.dimensions <= AI_EMBEDDING_DIMENSIONS.max
    && typeof p.consistent === "boolean" && typeof p.distinct === "boolean") {
    return { kind: "embedding", dimensions: p.dimensions, consistent: p.consistent, distinct: p.distinct };
  }
  if (p.kind === "reranking" && keys(p) === "documents,kind,results,topMatched"
    && p.documents === 4 && typeof p.results === "number" && Number.isSafeInteger(p.results) && p.results >= 0 && p.results <= 4
    && typeof p.topMatched === "boolean") {
    return { kind: "reranking", documents: 4, results: p.results, topMatched: p.topMatched };
  }
  return null;
}

export function hasAiProbeSupportProof(capability: AiProbeCapability, value: unknown, minimumStreamBatches = 1): boolean {
  if (capability === "chat" || capability === "json" || capability === "vision" || capability === "pdf") return value == null;
  const p = parseAiProbeProof(value);
  switch (capability) {
    case "stream": return p?.kind === "stream" && p.deltaEventCount > 0 && p.deltaArrivalBatches >= minimumStreamBatches && p.earlyContent && p.completed;
    case "tools": return p?.kind === "tools" && p.fixedCallMatched && p.executed === false;
    case "embedding": return p?.kind === "embedding" && p.consistent && p.distinct && p.dimensions >= AI_EMBEDDING_DIMENSIONS.min;
    case "reranking": return p?.kind === "reranking" && p.topMatched && p.results >= 1;
  }
}
