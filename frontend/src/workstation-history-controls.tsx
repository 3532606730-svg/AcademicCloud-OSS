import { useSyncExternalStore } from "react";
import { ArrowLeftIcon } from "./icons.tsx";
import { useLanguage } from "./i18n-react.tsx";

function subscribeHistory(update: () => void) {
  const navigation = window.navigation;
  navigation?.addEventListener("currententrychange", update);
  return () => navigation?.removeEventListener("currententrychange", update);
}

export function WorkstationHistoryControls() {
  const { language } = useLanguage();
  const back = useSyncExternalStore(subscribeHistory, () => window.navigation?.canGoBack ?? false);
  const forward = useSyncExternalStore(subscribeHistory, () => window.navigation?.canGoForward ?? false);
  const backLabel = language === "zh-CN" ? "后退" : "Back";
  const forwardLabel = language === "zh-CN" ? "前进" : "Forward";
  return <div className="workstation-history-controls">
    <button type="button" title={backLabel} aria-label={backLabel} disabled={!back} onClick={() => window.history.back()}>
      <ArrowLeftIcon />
    </button>
    <button type="button" title={forwardLabel} aria-label={forwardLabel} disabled={!forward} onClick={() => window.history.forward()}>
      <span style={{ display: "flex", transform: "rotate(180deg)" }}><ArrowLeftIcon /></span>
    </button>
  </div>;
}
