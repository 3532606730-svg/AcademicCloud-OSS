import { useEffect, useEffectEvent, useRef, useState } from "react";
import { isImeKey } from "./ime-key.ts";

/** Text that is edited where it stands. Unless it is optional, an empty value is never saved: leaving the field brings the old one back. */
export function EditableText({ value, label, className, focus = false, live = false, optional = false, maxLength = 240, placeholder, onFocused, onChange, onDone }: {
  value: string; label: string; className: string; focus?: boolean; maxLength?: number; placeholder?: string;
  /** Report every keystroke; otherwise only when the field is left. */
  live?: boolean; optional?: boolean; onFocused?: (() => void) | undefined;
  onChange: (value: string) => void; onDone?: (() => void) | undefined;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState<string | null>(null);
  const begin = useEffectEvent(() => { field.current?.focus(); field.current?.select(); onFocused?.(); });
  useEffect(() => { if (focus) begin(); }, [focus]);
  const send = (next: string) => { const clean = next.replace(/\s+/gu, " ").trim(); if ((clean || optional) && clean !== value) onChange(clean); };
  return <textarea ref={field} className={className} rows={1} maxLength={maxLength} aria-label={label} value={text ?? value} spellCheck={false}
    {...(placeholder && { placeholder })}
    onChange={event => {
      const next = event.target.value.replace(/\s*[\r\n]+\s*/gu, " ");
      setText(next);
      if (live && !(event.nativeEvent as InputEvent).isComposing) send(next);
    }}
    onCompositionEnd={event => { if (live) send(event.currentTarget.value); }}
    onBlur={() => { if (text !== null) send(text); setText(null); }}
    onKeyDown={event => {
      if (isImeKey(event.nativeEvent)) return;
      event.stopPropagation();
      if (event.key === "Enter") { event.preventDefault(); (onDone ?? (() => field.current?.blur()))(); }
      if (event.key === "Escape") { event.preventDefault(); if (!live) setText(null); field.current?.blur(); }
    }}/>;
}

/** A draft is named where its name stands. */
export function DraftTitle({ title, ...props }: {
  title: string; label: string; focus?: boolean; onFocused?: (() => void) | undefined;
  onChange: (title: string) => void; onDone?: (() => void) | undefined;
}) {
  return <EditableText {...props} value={title} className="draft-title" live/>;
}
