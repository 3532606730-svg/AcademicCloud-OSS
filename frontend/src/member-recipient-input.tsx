import { useEffect, useId, useState } from "react";
import type { SharedProjectsApi } from "./shared-projects-api.ts";

type MemberLookup = SharedProjectsApi["recipients"];
type LookupResult = { items: { login: string }[]; unavailable?: true };

export function useMemberRecipients(account: string, lookup: MemberLookup | undefined, query: string | undefined) {
  const [result, setResult] = useState<{ account: string; lookup: MemberLookup; query: string; value: LookupResult }>();
  useEffect(() => {
    if (!lookup || query === undefined) return;
    const stop = new AbortController();
    const accept = (value: LookupResult) => {
      if (!stop.signal.aborted) setResult({ account, lookup, query, value });
    };
    const timer = window.setTimeout(() => {
      void lookup(account, query, stop.signal).then(accept, () => accept({ items: [], unavailable: true }));
    }, query ? 180 : 0);
    return () => { stop.abort(); window.clearTimeout(timer); };
  }, [account, lookup, query]);
  if (result?.account === account && result.lookup === lookup && result.query === query) return result.value;
  return null;
}

export function MemberRecipientInput({ account, lookup, value, onChange, zh, required, disabled, autoFocus }: {
  account: string;
  lookup?: MemberLookup | undefined;
  value: string;
  onChange: (login: string) => void;
  zh: boolean;
  required: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const listId = useId();
  const invalid = /\s/u.test(value.trim());
  const suggestions = useMemberRecipients(account, lookup, invalid || disabled ? undefined : value.trim())?.items ?? [];
  return <>
    <input list={lookup ? listId : undefined} maxLength={254} required={required} disabled={disabled} value={value}
      aria-invalid={invalid} aria-describedby={invalid ? `${listId}-error` : undefined}
      autoFocus={autoFocus} autoComplete="off" placeholder={zh ? "选择或输入会员登录名" : "Choose or enter a member login"}
      onChange={event => onChange(event.target.value)}/>
    {lookup && <datalist id={listId}>
      {suggestions.map(({ login }) => <option key={login} value={login}/>)}
    </datalist>}
    {invalid && <span role="alert" id={`${listId}-error`}>{zh ? "登录名中不能有空格。" : "A login cannot contain spaces."}</span>}
  </>;
}
