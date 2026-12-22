import { useEffect, useState } from "react";
import { desktopHost } from "./desktop-host.ts";
import { readDesktopPreference, useDesktopPreference, writeDesktopPreference } from "./desktop-preference-state.ts";
import { useLanguage } from "./i18n-react.tsx";

// Each server has its own storage. Preserve the invitation across a restart before sign-in.
const invitation = "optional-setup";

export function useSetupInvitation(firstRun: boolean) {
  useEffect(() => {
    if (firstRun && !readDesktopPreference(invitation, "")) writeDesktopPreference(invitation, "pending");
  }, [firstRun]);
}

export function DesktopSetupInvitation() {
  const { language, t } = useLanguage();
  const zh = language === "zh-CN";
  const pending = useDesktopPreference(invitation, "") === "pending";
  const [state, setState] = useState<"idle" | "opening" | "failed" | "closed">("idle");
  const host = desktopHost()?.workstation;
  if (!pending || state === "closed" || host?.kind !== "workspace") return null;

  function dismiss() {
    setState("closed");
    writeDesktopPreference(invitation, "closed");
  }

  return <section className="alert alert--success" aria-label={zh ? "可选组件" : "Optional components"}>
    <span>{state === "failed"
      ? <span role="alert">{zh ? "无法打开偏好设置，请重试。" : "Couldn’t open Preferences. Try again."}</span>
      : zh ? "需要 AI、OCR 或字体？可随时在偏好设置的「外观」中检查环境。" :
        "You can check AI, OCR and fonts anytime in Preferences → Appearance."}</span>
    <button type="button" disabled={state === "opening"} onClick={async () => {
      setState("opening");
      if (await host.open("appearance").catch(() => false)) dismiss();
      else setState(current => current === "closed" ? current : "failed");
    }}>{zh ? "检查环境" : "Check setup"}</button>
    <button type="button" onClick={dismiss}>{t("alert.dismiss")}</button>
  </section>;
}
