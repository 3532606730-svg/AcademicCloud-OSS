import { useState } from "react";
import { useLanguage } from "./i18n-react.tsx";

// Only the visible rows are paginated. Uploads continue on every page.
export function useUploadPage(count: number) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const [page, setPage] = useState(0);
  const size = 40;
  const last = Math.max(0, Math.ceil(count / size) - 1);
  const current = Math.min(page, last);
  const start = current * size;
  const end = Math.min(start + size, count);
  const controls = last > 0 && <div className="upload-pages">
    <button type="button" disabled={!current} onClick={() => setPage(current - 1)}>{zh ? "上一页" : "Previous"}</button>
    <span>{start + 1}–{end} / {count}</span>
    <button type="button" disabled={current === last} onClick={() => setPage(current + 1)}>{zh ? "下一页" : "Next"}</button>
  </div>;
  return { start, end, controls };
}
