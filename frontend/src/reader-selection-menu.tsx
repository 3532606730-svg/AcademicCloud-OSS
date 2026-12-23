import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export interface SelectionAction { label: string; run: () => void; main?: boolean; disabled?: boolean | undefined }

const GAP = 8;

/** What can be done with the selected passage, right beside it. The same actions stay in the reading tools. */
export function ReaderSelectionMenu({ area, quote, actions, zh }: {
  /** The scrolling part of the reader. The bar never leaves it. */
  area: RefObject<HTMLElement | null>;
  quote: string;
  actions: readonly SelectionAction[];
  zh: boolean;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const [selecting, setSelecting] = useState(false);
  const [closed, setClosed] = useState("");
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const shown = !selecting && closed !== quote;

  // A bar that follows the pointer while text is being selected gets in its way.
  useEffect(() => {
    const down = (event: PointerEvent) => { if (!(event.target instanceof Node && bar.current?.contains(event.target))) setSelecting(true); };
    const up = () => setSelecting(false);
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setClosed(quote); };
    document.addEventListener("pointerdown", down);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
      document.removeEventListener("keydown", key);
    };
  }, [quote]);

  useLayoutEffect(() => {
    if (!shown) return;
    const locate = () => {
      const selected = window.getSelection(), frame = area.current?.getBoundingClientRect(), own = bar.current?.getBoundingClientRect();
      if (!selected?.rangeCount || !frame || !own) return;
      const range = selected.getRangeAt(0);
      if (!range.getBoundingClientRect) return;
      const text = range.getBoundingClientRect();
      if (text.bottom < frame.top || text.top > frame.bottom) { setPlace(null); return; }
      const above = text.top - own.height - GAP, below = text.bottom + GAP;
      // A tall vertical column can fill the reader. Then the bar stays inside, at the top.
      const top = above >= frame.top + 4 ? above : below + own.height <= frame.bottom - 4 ? below : frame.top + 4;
      const left = Math.max(frame.left + 4, Math.min(text.left + text.width / 2 - own.width / 2, frame.right - own.width - 4));
      setPlace(previous => previous && previous.left === left && previous.top === top ? previous : { left, top });
    };
    locate();
    window.addEventListener("resize", locate);
    document.addEventListener("scroll", locate, true);
    return () => { window.removeEventListener("resize", locate); document.removeEventListener("scroll", locate, true); };
  }, [shown, quote, area, actions.length]);

  if (!shown) return null;
  return <div ref={bar} className="reader-selection-menu" role="toolbar" aria-label={zh ? "选中文字的操作" : "Actions on the selected text"}
    style={place ?? { visibility: "hidden", left: 0, top: 0 }}>
    {actions.map(action => <button key={action.label} type="button" data-main={action.main || undefined} disabled={action.disabled}
      onMouseDown={event => event.preventDefault()} onClick={action.run}>{action.label}</button>)}
  </div>;
}
