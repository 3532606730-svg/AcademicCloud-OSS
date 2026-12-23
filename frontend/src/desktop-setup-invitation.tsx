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

  return <section className="alert alert--success" aria-label={zh ? "开始使用" : "Getting started"}>
    <span>{state === "failed"
      ? <span role="alert">{zh ? "无法打开偏好设置，请重试。" : "Couldn’t open Preferences. Try again."}</span>
      : zh ? "把 PDF 拖进来就能开始阅读和写作。想让助手查资料、改文稿，可以接上一个 AI。" :
        "Drop in PDFs to start reading and writing. Connect an AI if you want an assistant that finds sources and edits drafts."}</span>
    <button type="button" disabled={state === "opening"} onClick={async () => {
      setState("opening");
      if (await host.open("ai").catch(() => false)) dismiss();
      else setState(current => current === "closed" ? current : "failed");
    }}>{zh ? "连接 AI" : "Connect an AI"}</button>
    <button type="button" onClick={dismiss}>{t("alert.dismiss")}</button>
  </section>;
}
