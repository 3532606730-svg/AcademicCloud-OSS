import { useEffect, useId, useRef, useState } from "react";
import { ApiError, type AcademicCloudApi, type LibraryHolding } from "./api.ts";
import { libraryHoldingDisplayTitle } from "./library-display-title.ts";
import type { Language } from "./i18n.ts";
import type { HoldingChoice } from "./holding-picker.tsx";
import type { DiscussionHoldingTarget } from "../../backend/src/contracts/member-discussions.ts";
import { MemberRecipientInput } from "./member-recipient-input.tsx";
import type { SharedProjectsApi } from "./shared-projects-api.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import { submitMessageOnEnter } from "./ime-key.ts";

export type ShareHoldingRequest = { target: DiscussionHoldingTarget; title: string; returnFocus: HTMLElement | null };

export async function holdingAttachment(api: AcademicCloudApi, libraryId: string,
  choice: Pick<HoldingChoice,"fileId" | "holding">, language: Language, signal?: AbortSignal) {
  const selected: LibraryHolding | undefined = choice.holding;
  const current = selected?.sourceId ? selected : (await api.getLibraryHoldingDetails(libraryId,choice.fileId,signal)).holding;
  if (!current?.sourceId || current.file.id !== choice.fileId || current.file.mediaType !== "application/pdf" ||
      (selected && selected.versionId !== current.versionId)) throw new ApiError(409,"concurrent_change");
  return { title: libraryHoldingDisplayTitle(current,language),
    target:{libraryId,fileId:choice.fileId,sourceId:current.sourceId,artifactVersionId:current.versionId} };
}

export function ShareHoldingDialog({ request, account, shared, zh, close, onSent }: {
  request: ShareHoldingRequest; account: string; shared: SharedProjectsApi; zh: boolean;
  close: () => void; onSent: (thread: string, recipient: string) => void;
}) {
  const [recipient,setRecipient] = useState("");
  const [note,setNote] = useState("");
  const [linkToPage, setLinkToPage] = useState(true);
  const { physicalPage, ...documentTarget } = request.target;
  const [busy,setBusy] = useState(false);
  const [failure,setFailure] = useState("");
  const [uncertain,setUncertain] = useState(false);
  const id = useId();
  const alive = useRef(true);
  const sending = useRef(false);
  const requestId = useRef<string | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const ref = useModalDialog(close,busy,request.returnFocus);

  async function send() {
    const login = recipient.trim();
    if (sending.current || !login || /\s/u.test(login)) return;
    sending.current = true;
    requestId.current ??= crypto.randomUUID();
    setBusy(true);
    setFailure("");
    try {
      const target = linkToPage ? request.target : documentTarget;
      const {discussion} = await shared.discussions.shareHolding(account,login,requestId.current,target,note);
      if (alive.current) onSent(discussion.id,discussion.peer);
    } catch (error) {
      if (!alive.current) return;
      if (error instanceof ApiError && [400,403,404,409].includes(error.status)) {
        setUncertain(false);
        requestId.current = null;
        setFailure(zh ? "无法发送。请核对接收人及两人能否打开这份原件。" : "Could not send. Check the recipient and that both of you can open this PDF.");
      } else {
        setUncertain(true);
        setFailure(zh ? "发送结果尚未确认。可以原样重试。" : "Delivery is unconfirmed. You can retry the same message.");
      }
    } finally {
      sending.current = false;
      if (alive.current) setBusy(false);
    }
  }

  return <dialog ref={ref} className="workbench-dialog workbench-picker" aria-labelledby={id}>
    <form onSubmit={event => { event.preventDefault(); void send(); }}>
      <h2 id={id}>{zh ? "发送文献" : "Send literature"}</h2>
      <p>{request.title}</p>
      <label>{zh ? "发送给" : "Send to"}
        <MemberRecipientInput account={account} lookup={shared.recipients} value={recipient} onChange={setRecipient} zh={zh} autoFocus required disabled={busy || uncertain}/>
      </label>
      {physicalPage !== undefined && <label>
        <input type="checkbox" checked={linkToPage} disabled={busy || uncertain}
          onChange={event => setLinkToPage(event.target.checked)}/>
        {zh ? `打开时定位到第 ${physicalPage} 页` : `Open at page ${physicalPage}`}
      </label>}
      <label>{zh ? "附言（选填）" : "Message (optional)"}
        <textarea value={note} maxLength={2000} onChange={event => setNote(event.target.value)} disabled={busy || uncertain}
          placeholder={zh ? "Ctrl+Enter 发送" : "Ctrl+Enter to send"} onKeyDown={submitMessageOnEnter}/>
      </label>
      {failure && <p role="alert">{failure}</p>}
      <div className="workbench-picker-actions">
        <button type="button" className="button button--quiet" disabled={busy} onClick={close}>{zh ? "关闭" : "Close"}</button>
        <button type="submit" className="button button--primary" disabled={busy || !recipient.trim() || /\s/u.test(recipient.trim())}>
          {busy ? (zh ? "正在发送…" : "Sending…") : uncertain ? (zh ? "重试" : "Retry") : (zh ? "发送" : "Send")}
        </button>
      </div>
    </form>
  </dialog>;
}
