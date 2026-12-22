import { useLayoutEffect, useRef, useState } from "react";
import "./desktop-workstation.css";

export function DesktopSplitter({ label }: { label: string }) {
  const [percent, setPercent] = useState(42);
  const separator = useRef<HTMLDivElement>(null);
  const size = (value: number) => setPercent(Math.max(30, Math.min(66, Math.round(value))));
  useLayoutEffect(() => {
    const layout = separator.current?.parentElement;
    layout?.style.setProperty("--desktop-reader-share", String(percent / 100));
    return () => { layout?.style.removeProperty("--desktop-reader-share"); };
  }, [percent]);
  return <div ref={separator} className="desktop-splitter" role="separator" tabIndex={0}
    aria-label={label} aria-orientation="vertical" aria-valuemin={30} aria-valuemax={66} aria-valuenow={percent}
    onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
    onPointerMove={event => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      const parent = event.currentTarget.parentElement;
      const left = parent?.querySelector(":scope > .research-page")?.getBoundingClientRect();
      const right = parent?.querySelector(":scope > .desktop-writing-split")?.getBoundingClientRect();
      if (left && right && right.right > left.left) size(100 * (event.clientX - left.left) / (right.right - left.left));
    }}
    onKeyDown={event => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      size(percent + (event.key === "ArrowLeft" ? -2 : 2));
    }}>
    <span aria-hidden="true" />
  </div>;
}
