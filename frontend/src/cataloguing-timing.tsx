import type { CataloguingStatus } from "../../backend/src/catalog-batch/history.ts";

function measured(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function duration(ms: number, zh: boolean) {
  if (ms < 1000) return `${Math.round(ms)} ${zh ? "毫秒" : "ms"}`;
  if (ms < 60_000) return `${Math.round(ms / 100) / 10} ${zh ? "秒" : "s"}`;
  if (ms < 3_600_000) return `${Math.round(ms / 6000) / 10} ${zh ? "分钟" : "min"}`;
  return `${Math.round(ms / 360_000) / 10} ${zh ? "小时" : "h"}`;
}

const stages = [
  ["download", "网络读取", "Network reads"], ["parse", "解析（含 OCR）", "Parsing incl. OCR"],
  ["inference", "推理（含排队）", "Inference incl. queue"], ["submit", "服务端提交", "Server processing"],
] as const;

export function CataloguingTiming({ batch, zh, estimating }: {
  batch: CataloguingStatus; zh: boolean; estimating: boolean;
}) {
  return <>{(["progress", "existing"] as const).map(key => {
    const progress = batch[key];
    if (!progress?.timing) return null;
    const { perMinute, averageMs, remainingMs, stagesMs } = progress.timing;
    const pending = estimating && progress.queued + progress.running > 0;
    const parts: string[] = [];
    const breakdown: string[] = [];
    if (progress.succeeded > 0) {
      if (measured(perMinute) && perMinute > 0) {
        const rate = perMinute < 0.01 ? "<0.01" : Math.round(perMinute * 100) / 100;
        parts.push(zh ? `每分钟完成 ${rate} 份` : `${rate} completed/min`);
      }
      if (measured(averageMs)) parts.push((zh ? "平均每份 " : "Average per item ") + duration(averageMs, zh));
      if (pending && measured(remainingMs) && remainingMs > 0) {
        parts.push((zh ? "按已完成任务的速度，预计还需 " : "Estimated time left at observed pace ") + duration(remainingMs, zh));
      }
      for (const [stage, chinese, english] of stages) {
        const ms = stagesMs?.[stage];
        if (measured(ms)) breakdown.push(`${zh ? chinese : english} ${duration(ms, zh)}`);
      }
    }
    if (!parts.length && !breakdown.length && !pending) return null;
    const label = key === "existing" ? (zh ? "已有任务" : "Existing tasks") : (zh ? "本批任务" : "This batch");
    return <p key={key}>
      {label} · {parts.length ? parts.join(" · ") : (zh ? "暂无速度数据" : "Rate unavailable")}
      {breakdown.length > 0 && <><br />{zh ? "阶段均值（本次运行最近 100 份以内）" : "Stage averages (up to 100 recent successes this session)"} · {breakdown.join(" · ")}</>}
      {key === "progress" && !breakdown.length && parts.length > 0 && (zh ? " · 暂无阶段耗时数据" : " · Stage times unavailable")}
    </p>;
  })}</>;
}
