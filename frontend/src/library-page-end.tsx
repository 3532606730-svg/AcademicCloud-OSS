import { useEffect, useEffectEvent, useRef } from "react";
import { describeError, translate, type Language } from "./i18n.ts";

const preload = 560;

/** Place this after the rows inside the scrolling viewport, never in the fixed status bar. */
export function LibraryPageEnd({ cursor, loading, error, onNext, language }: {
  cursor: string;
  loading: boolean;
  error: unknown;
  onNext: () => void;
  language: Language;
}) {
  const end = useRef<HTMLDivElement>(null);
  const request = useEffectEvent((seen: string) => {
    if (seen === cursor && !loading && error === null) onNext();
  });
  useEffect(() => {
    const marker = end.current;
    if (!marker || loading || error !== null) return;
    const root = marker.closest(".lwt-scroll");
    let active = true;
    const next = () => {
      if (!active) return;
      active = false;
      request(cursor);
    };
    if (typeof IntersectionObserver === "function") {
      const observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) next();
      }, { root, rootMargin: `0px 0px ${preload}px 0px` });
      observer.observe(marker);
      return () => { active = false; observer.disconnect(); };
    }
    const check = () => {
      const bottom = root?.getBoundingClientRect().bottom ?? window.innerHeight;
      if (marker.getBoundingClientRect().top <= bottom + preload) next();
    };
    const target = root ?? window;
    target.addEventListener("scroll", check, true);
    window.addEventListener("resize", check);
    if (marker.getClientRects().length) check();
    return () => {
      active = false;
      target.removeEventListener("scroll", check, true);
      window.removeEventListener("resize", check);
    };
  }, [cursor, loading, error]);

  return <div className="library-page-end" ref={end} style={{ minHeight: 1 }}>
    {loading ? <span className="muted" role="status">{translate(language, "library.loadingMore")}</span>
      : error !== null && <span role="alert">{describeError(error, language)}{" "}
        <button type="button" className="button button--small" onClick={onNext}>{language === "zh-CN" ? "重试" : "Retry"}</button>
      </span>}
  </div>;
}
