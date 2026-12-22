import { useContext, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "./api.ts";
import type {
  AcademicCloudApi,
  DependencyStatusLevel,
  DomainStorageStats,
  Invitation,
  ManagedAccount,
  QuotaStatus,
  SystemDependencyCheck,
  SystemDependencyId,
  SystemStatusReport,
  SystemStorageStats,
} from "./api.ts";
import { AnnouncementAdministrationPanel } from "./announcements.tsx";
import { AuditPanel } from "./audit.tsx";
import { describeError, formatDate, type Language } from "./i18n.ts";
import { useLanguage } from "./i18n-react.tsx";
import type { OcrContribution, OcrContributionsApi, OcrDecision, OcrReview } from "./local-ocr-api.ts";
import { ReviewTools } from "./contribution-checks.tsx";
import { DelegationPanel, ReviewRecord } from "./ocr-delegation.tsx";
import type { PaintedOcrPage } from "./local-ocr-frame.ts";
import { ContributionVersions, contributionLabel } from "./ocr-contributions.tsx";
import { ContributionReviewPanel } from "./shared-library.tsx";
import { useModalDialog } from "./use-modal-dialog.ts";
import { LoadingRows } from "./workspace-feedback.tsx";

function invitationStatusKey(status: Invitation["status"]) {
  switch (status) {
    case "available": return "accounts.invitationAvailable" as const;
    case "expired": return "accounts.invitationExpired" as const;
    case "consumed": return "accounts.invitationConsumed" as const;
    case "revoked": return "accounts.invitationRevoked" as const;
  }
}

export type OwnerAdministrationSection = "members" | "contributions" | "announcements" | "activity" | "system" | "ocr-retention";

export function OwnerAdministrationDialog({
  api,
  ownerId,
  onClose,
  returnFocus,
  onAnnouncementChanged,
  onLibraryChanged,
  initialSection = "members",
}: {
  api: AcademicCloudApi;
  ownerId: string;
  onClose: () => void;
  returnFocus: HTMLElement | null;
  onAnnouncementChanged: () => void;
  onLibraryChanged: () => void;
  initialSection?: OwnerAdministrationSection;
}) {
  const { language, t } = useLanguage();
  const [section, setSection] = useState<OwnerAdministrationSection>(initialSection);
  useEffect(() => setSection(initialSection), [initialSection]);
  const retention = api.localOcr?.contributions;
  const activeSection = section === "ocr-retention" && !retention ? "members" : section;
  const dialogRef = useModalDialog(onClose, false, returnFocus);
  const sections: Array<{ id: OwnerAdministrationSection; label: string }> = [
    { id: "members", label: t("ownerAdmin.members") },
    { id: "contributions", label: t("ownerAdmin.contributions") },
    ...(retention ? [{ id: "ocr-retention" as const, label: language === "zh-CN" ? "公共 OCR 贡献" : "Shared OCR contributions" }] : []),
    { id: "announcements", label: t("ownerAdmin.announcements") },
    { id: "activity", label: t("ownerAdmin.activity") },
    { id: "system", label: t("ownerAdmin.system") },
  ];
  const activeLabel = sections.find((item) => item.id === activeSection)?.label ?? "";

  return (
    <dialog ref={dialogRef} className="owner-administration-modal" aria-labelledby="owner-administration-title">
      <header>
        <div>
          <span className="owner-administration-kicker">AcademicCloud</span>
          <h2 id="owner-administration-title">{t("ownerAdmin.title")}</h2>
        </div>
        <button className="button button--quiet" type="button" onClick={onClose} aria-label={t("ownerAdmin.closeAria")}>{t("preview.close")}</button>
      </header>
      <div className="owner-administration-layout">
        <nav className="owner-administration-nav" aria-label={t("ownerAdmin.sectionsAria")}>
          {sections.map((item) => (
            <button
              key={item.id}
              type="button"
              className={activeSection === item.id ? "owner-administration-nav-item is-active" : "owner-administration-nav-item"}
              aria-current={activeSection === item.id ? "page" : undefined}
              onClick={() => setSection(item.id)}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <section className="owner-administration-content" aria-labelledby="owner-administration-section-title">
          <h3 id="owner-administration-section-title">{activeLabel}</h3>
          {activeSection === "members" && <AccountAdministrationPanel api={api} ownerId={ownerId} />}
          {activeSection === "contributions" && <ContributionReviewPanel api={api} onChanged={onLibraryChanged} />}
          {activeSection === "ocr-retention" && retention && <OcrReviewPanel key={ownerId} api={retention} library={api} />}
          {activeSection === "announcements" && <AnnouncementAdministrationPanel api={api} onChanged={onAnnouncementChanged} />}
          {activeSection === "activity" && <AuditPanel api={api} />}
          {activeSection === "system" && <SystemStatusPanel api={api} />}
        </section>
      </div>
    </dialog>
  );
}

function OcrReviewPanel({ api, library }: { api: OcrContributionsApi; library: AcademicCloudApi }) {
  const { language } = useLanguage();
  const zh = language === "zh-CN";
  const [items, setItems] = useState<OcrContribution[]>([]);
  const [nextAfter, setNextAfter] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const request = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const live = useRef(false);
  const activeApi = useRef(api); activeApi.current = api;
  const deciding = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const load = useCallback(async (after?: string) => {
    const current = ++request.current;
    controller.current?.abort();
    const abort = new AbortController(); controller.current = abort;
    setLoading(true); setError(null);
    if (!after) { setItems([]); setNextAfter(null); }
    try {
      const result = await api.list("review", undefined, after, abort.signal);
      if (abort.signal.aborted || current !== request.current) return;
      setItems(previous => [...new Map([...(after ? previous : []), ...result.items].map(item => [item.id, item])).values()]);
      setNextAfter(result.nextAfter);
    } catch (caught) {
      if (abort.signal.aborted || current !== request.current) return;
      setError(caught);
      if (caught instanceof ApiError && [401, 403, 404].includes(caught.status)) { setItems([]); setNextAfter(null); }
    } finally {
      if (!abort.signal.aborted && current === request.current) setLoading(false);
    }
  }, [api]);
  useEffect(() => {
    deciding.current = false; setBusyId(null); setNotice("");
    void load();
    return () => { request.current++; controller.current?.abort(); };
  }, [load]);
  const [selected, setSelected] = useState<string>();
  const [review, setReview] = useState<OcrReview>();
  async function decide(item: OcrContribution, decision: Exclude<OcrDecision, "withdraw">) {
    if (deciding.current || loading) return;
    deciding.current = true; setBusyId(item.id); setError(null); setNotice("");
    try {
      const result = await api.decide(item, decision);
      if (!live.current || activeApi.current !== api) return;
      if ((decision === "restore" ? result.restoredFrom !== item.id : result.id !== item.id) || result.state !== ({restore:"approved",approve:"approved", reject:"rejected", revoke:"revoked"} as const)[decision]) throw new Error("state_changed");
      setNotice(zh ? "已更新贡献记录。" : "Contribution updated.");
    } catch {
      if (!live.current || activeApi.current !== api) return;
      setNotice(zh ? "无法确认处理结果，请核对最新记录。" : "Decision unconfirmed. Check the latest records.");
    } finally {
      if (live.current && activeApi.current === api) {
        deciding.current = false; setBusyId(null); setSelected(undefined); void load();
      }
    }
  }
  return <div className="account-administration-body owner-administration-panel">
    <div className="account-administration-section-heading">
      <h4>{zh ? "公共 OCR 投稿及版本记录" : "Shared OCR submissions and versions"}</h4>
      <button type="button" disabled={loading || !!busyId} onClick={() => { setReview(undefined); setNotice(""); setSelected(undefined); void load(); }}>{zh ? "刷新" : "Refresh"}</button>
    </div>
    {error !== null && <p role="alert">{describeError(error, language)}</p>}
    {notice && <p role="status">{notice}</p>}
    {loading && <LoadingRows />}
    {!loading && !error && !items.length && <p>{zh ? "暂无投稿。" : "No submissions."}</p>}
    {review && <ReviewRecord result={review}/>}
    {items.map(item => <article key={item.id} className="ocr-review">
      <button className="button button--quiet" type="button" disabled={loading || !!busyId} aria-expanded={selected === item.id}
        onClick={() => { setReview(undefined); setSelected(current => current === item.id ? undefined : item.id); }}>{item.displayName && <><bdi>{item.displayName}</bdi> · </>}{contributionLabel(item, zh)}</button>
      {selected === item.id && <CompareOcr key={item.digest} item={item} api={api} library={library} busy={loading || !!busyId} decide={decision => void decide(item, decision)}
        onBusy={busy => setBusyId(busy ? item.id : null)}
        onDisabled={() => {
          setNotice(zh ? "已关闭本册委托。请核对最新记录，关闭前已公开的版本仍需单独撤销。" : "Book delegation disabled. Check the latest records. Previously published versions must be revoked separately.");
          setReview(undefined); setSelected(undefined); void load();
        }}
        onReview={(result,disableFailed) => {
          setNotice(disableFailed ? (zh ? "无法确认本册委托已关闭，请重新核对授权。" : "Could not confirm deactivation. Check book delegation again.") : "");
          setReview(result); setSelected(undefined); void load();
        }}/>}
    </article>)}
    {nextAfter && <button type="button" disabled={loading || !!busyId} onClick={() => void load(nextAfter)}>{zh ? "更多记录" : "Load more records"}</button>}
  </div>;
}

function CompareOcr({item, api, library, busy, decide, onBusy, onReview, onDisabled}: {onBusy:(busy:boolean)=>void; onReview:(result:OcrReview,disableFailed?:boolean)=>void; onDisabled:()=>void; item: OcrContribution; api: OcrContributionsApi;
  library: AcademicCloudApi; busy: boolean; decide: (decision: Exclude<OcrDecision, "withdraw">) => void}) {
  const zh = useLanguage().language === "zh-CN";
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [rendered, setRendered] = useState(false);
  const ReviewReader = useContext(ReviewTools)?.reader;
  const [frame, setFrame] = useState<PaintedOcrPage | null>(null);
  const [compared, setCompared] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!ReviewReader) return;
    let live = true;
    setUrl(undefined); setFailed(false); setCompared(false); setRendered(false);
    void library.createLibraryDownload(item.libraryId, item.resourceId, "inline").then(grant => {
      if (!live) return;
      if (!grant.source || grant.source.resourceId !== item.resourceId || grant.source.sourceId !== item.sourceId) { setFailed(true); return; }
      setUrl(grant.url.split("#")[0]);
    }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [library, item.libraryId, item.resourceId, item.sourceId, attempt, ReviewReader]);
  return <>
    <div className="ocr-review-compare">
      {!ReviewReader ? <p>{zh ? "请在工作站核对原件。" : "Open the workstation to compare the original."}</p> : failed ? <p role="alert">{zh ? "无法核对原件版本。" : "Could not verify the original."}
        <button type="button" onClick={() => setAttempt(n => n+1)}>{zh ? "重试" : "Retry"}</button></p> :
        url ? <Suspense fallback={<LoadingRows/>}><ReviewReader inModal url={url} page={item.physicalPage} title={item.displayName || (zh ? "投稿原件" : "Original document")}
          onPageChange={() => {}} onPageRendered={page => setRendered(page === item.physicalPage)}
          onReviewPage={(page, frame) => setFrame(page === item.physicalPage ? frame : null)}
          onPageUnavailable={() => { setFrame(null); setRendered(false); setCompared(false); }} onError={() => setFailed(true)} /></Suspense> : <LoadingRows/>}
      <pre dir="auto">{item.text}</pre>
    </div>
    {item.aiReview && <ReviewRecord result={item.aiReview} item={item}/>}
    {ReviewReader && api.delegation && api.saveDelegation && <DelegationPanel api={api} registry={library.aiGateway?.registry} item={item}
      frame={rendered && !failed ? frame : null} busy={busy} onBusy={onBusy} onReview={onReview} onDisabled={onDisabled}/>}
    {(item.state === "pending" || (item.state === "revoked" && item.expectedCurrent !== undefined)) && <>
      <label><input type="checkbox" checked={compared} disabled={busy || failed || !rendered} onChange={event => setCompared(event.target.checked)}/>
        {zh ? "已对照本页原件核实全文" : "I compared the full text with this original page"}</label>
      <button type="button" disabled={busy || failed || !rendered || !compared} onClick={() => decide(item.state === "revoked" ? "restore" : "approve")}>
        {item.state === "revoked" ? (zh ? "恢复为新的公开版本" : "Restore as a new publication") : (zh ? "批准公开" : "Approve publication")}</button>
    </>}
    {item.state === "pending" && <>
      <button type="button" disabled={busy} onClick={() => decide("reject")}>{zh ? "拒绝投稿" : "Reject submission"}</button>
    </>}
    {item.state === "approved" && <button type="button" disabled={busy} onClick={() => decide("revoke")}>{zh ? "撤销公开" : "Revoke publication"}</button>}
    <ContributionVersions api={api} page={item}/>
  </>;
}

function AccountAdministrationPanel({
  api,
  ownerId,
}: {
  api: AcademicCloudApi;
  ownerId: string;
}) {
  const { language, t } = useLanguage();
  const [accounts, setAccounts] = useState<ManagedAccount[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [oneTimeLink, setOneTimeLink] = useState<string | null>(null);
  const [credentialResetLink, setCredentialResetLink] = useState<{
    loginName: string;
    link: string;
    expiresAt: string;
  } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  useEffect(() => {
    let live = true;
    setLoading(true);
    Promise.all([api.listAccounts(showArchived), api.listInvitations()]).then(
      ([nextAccounts, nextInvitations]) => {
        if (!live) return;
        setAccounts(nextAccounts);
        setInvitations(nextInvitations);
      },
      (caught: unknown) => {
        if (live) setError(caught);
      },
    ).finally(() => {
      if (live) setLoading(false);
    });
    return () => {
      live = false;
    };
  }, [api, showArchived]);

  async function createInvitation() {
    setBusyId("create-invitation");
    setError(null);
    setOneTimeLink(null);
    try {
      const created = await api.createInvitation();
      setOneTimeLink(`${window.location.origin}/#/invite/${created.rawToken}`);
      setInvitations((current) => [created.invitation, ...current.filter((item) => item.id !== created.invitation.id)]);
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusyId(null);
    }
  }

  async function revokeInvitation(invitationId: string) {
    setBusyId(`invite-${invitationId}`);
    setError(null);
    try {
      const updated = await api.revokeInvitation(invitationId);
      setInvitations((current) => current.map((item) => item.id === updated.id ? updated : item));
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusyId(null);
    }
  }

  async function setMemberState(account: ManagedAccount, state: ManagedAccount["state"]) {
    setBusyId(`account-${account.id}`);
    setError(null);
    try {
      const updated = await api.setAccountState(account.id, state);
      setAccounts((current) => updated.state === "archived" && !showArchived
        ? current.filter((item) => item.id !== updated.id)
        : current.map((item) => item.id === updated.id ? updated : item));
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusyId(null);
    }
  }

  async function issueCredentialReset(account: ManagedAccount) {
    setBusyId(`credential-reset-${account.id}`);
    setError(null);
    setCredentialResetLink(null);
    try {
      const created = await api.issueCredentialReset(account.id);
      setCredentialResetLink({
        loginName: account.loginName,
        link: `${window.location.origin}/#/reset/${created.rawToken}`,
        expiresAt: created.reset.expiresAt,
      });
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusyId(null);
    }
  }

  const availableInvitations = invitations.filter((invitation) => invitation.status === "available");
  const historicalInvitations = invitations.filter((invitation) => invitation.status !== "available");

  return (
      <div className="account-administration-body owner-administration-panel">
        {error !== null && <div className="alert alert--error" role="alert">{describeError(error, language)}</div>}
        {loading ? <LoadingRows /> : (
          <>
            <section aria-labelledby="account-list-title">
              <div className="account-administration-section-heading">
                <h3 id="account-list-title">{t("accounts.members")}</h3>
                <button className="button button--quiet button--small" type="button" disabled={busyId !== null} onClick={() => setShowArchived((current) => !current)}>
                  {showArchived ? t("accounts.hideArchived") : t("accounts.showArchived")}
                </button>
              </div>
              <div className="account-administration-list">
                {accounts.map((account) => (
                  <article className="account-administration-row" key={account.id}>
                    <div>
                      <strong>{account.loginName}</strong>
                      <span>{account.role === "owner" ? t("accounts.owner") : t("accounts.member")} · {account.state === "active" ? t("accounts.active") : account.state === "disabled" ? t("accounts.disabled") : t("accounts.archived")}</span>
                    </div>
                    {account.role === "member" && account.id !== ownerId && (
                      <div className="account-administration-row-actions">
                        {account.state !== "archived" && (
                          <button className="button button--small" type="button" disabled={busyId !== null} onClick={() => void issueCredentialReset(account)}>{t("credentialReset.issue")}</button>
                        )}
                        {account.state === "active" && (
                          <button className="button button--small button--danger" type="button" disabled={busyId !== null} onClick={() => void setMemberState(account, "disabled")}>{t("accounts.disable")}</button>
                        )}
                        {account.state === "disabled" && (
                          <>
                            <button className="button button--small" type="button" disabled={busyId !== null} onClick={() => void setMemberState(account, "active")}>{t("accounts.enable")}</button>
                            <button className="button button--small button--quiet" type="button" disabled={busyId !== null} onClick={() => void setMemberState(account, "archived")}>{t("accounts.archive")}</button>
                          </>
                        )}
                        {account.state === "archived" && (
                          <button className="button button--small" type="button" disabled={busyId !== null} onClick={() => void setMemberState(account, "disabled")}>{t("accounts.unarchive")}</button>
                        )}
                      </div>
                    )}
                  </article>
                ))}
              </div>
              {credentialResetLink !== null && (
                <div className="invitation-link" role="status">
                  <label htmlFor="one-time-credential-reset-link">{t("credentialReset.oneTimeLink", { name: credentialResetLink.loginName })}</label>
                  <input id="one-time-credential-reset-link" readOnly value={credentialResetLink.link} onFocus={(event) => event.currentTarget.select()} />
                  <span>{t("credentialReset.expires", { date: formatDate(credentialResetLink.expiresAt, language) })}</span>
                  <button className="button button--quiet button--small" type="button" onClick={() => setCredentialResetLink(null)}>{t("accounts.dismissLink")}</button>
                </div>
              )}
            </section>
            <section aria-labelledby="invitation-list-title">
              <div className="account-administration-section-heading">
                <h3 id="invitation-list-title">{t("accounts.invitations")}</h3>
                <button className="button button--primary button--small" type="button" disabled={busyId !== null} onClick={() => void createInvitation()}>{t("accounts.createInvitation")}</button>
              </div>
              {oneTimeLink !== null && (
                <div className="invitation-link" role="status">
                  <label htmlFor="one-time-invitation-link">{t("accounts.oneTimeLink")}</label>
                  <input id="one-time-invitation-link" readOnly value={oneTimeLink} onFocus={(event) => event.currentTarget.select()} />
                  <button className="button button--quiet button--small" type="button" onClick={() => setOneTimeLink(null)}>{t("accounts.dismissLink")}</button>
                </div>
              )}
              {invitations.length === 0 ? <p className="account-administration-empty">{t("accounts.noInvitations")}</p> : (
                <>
                  {availableInvitations.length === 0 ? <p className="account-administration-empty">{t("accounts.noAvailableInvitations")}</p> : (
                    <div className="account-administration-list">
                      {availableInvitations.map((invitation) => (
                        <article className="account-administration-row" key={invitation.id}>
                          <div>
                            <strong>{t(invitationStatusKey(invitation.status))}</strong>
                            <span>{t("accounts.expires", { date: formatDate(invitation.expiresAt, language) })}</span>
                          </div>
                          <button className="button button--small button--danger" type="button" disabled={busyId !== null} onClick={() => void revokeInvitation(invitation.id)}>{t("accounts.revoke")}</button>
                        </article>
                      ))}
                    </div>
                  )}
                  {historicalInvitations.length > 0 && (
                    <details className="invitation-history">
                      <summary>{t("accounts.invitationHistory", { count: historicalInvitations.length })}</summary>
                      <div className="account-administration-list">
                        {historicalInvitations.map((invitation) => (
                          <article className="account-administration-row" key={invitation.id}>
                            <div>
                              <strong>{t(invitationStatusKey(invitation.status))}</strong>
                              <span>{t("accounts.expires", { date: formatDate(invitation.expiresAt, language) })}</span>
                            </div>
                          </article>
                        ))}
                      </div>
                    </details>
                  )}
                </>
              )}
            </section>
          </>
        )}
      </div>
  );
}


function statusLevelKey(level: DependencyStatusLevel) {
  switch (level) {
    case "healthy": return "systemStatus.level.healthy" as const;
    case "warning": return "systemStatus.level.warning" as const;
    case "unavailable": return "systemStatus.level.unavailable" as const;
    case "unverified": return "systemStatus.level.unverified" as const;
  }
}

function dependencyItemKey(id: SystemDependencyId) {
  switch (id) {
    case "api_process": return "systemStatus.item.api_process" as const;
    case "database": return "systemStatus.item.database" as const;
    case "storage": return "systemStatus.item.storage" as const;
    case "multipart_control_plane": return "systemStatus.item.multipart_control_plane" as const;
    case "backup_freshness": return "systemStatus.item.backup_freshness" as const;
    case "host_resources": return "systemStatus.item.host_resources" as const;
    case "tls_certificate": return "systemStatus.item.tls_certificate" as const;
  }
}

function formatDateTime(value: string | null, language: Language): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function describeDependencyDetail(check: SystemDependencyCheck, language: Language): string {
  const zh = language === "zh-CN";
  const s = check.summary;
  switch (check.id) {
    case "api_process": {
      const uptime = typeof s.uptimeSeconds === "number" ? s.uptimeSeconds : null;
      return uptime === null
        ? (zh ? "服务运行中" : "Service running")
        : (zh ? `已运行 ${uptime} 秒` : `Running (${uptime}s uptime)`);
    }
    case "database": {
      if (check.status === "unavailable") return zh ? "数据库不可用或校验未通过" : "Database unreachable or check failed";
      const current = typeof s.schemaVersion === "number" ? s.schemaVersion : null;
      const head = typeof s.migrationHead === "number" ? s.migrationHead : null;
      if (current !== null && head !== null) {
        return zh ? `结构版本 ${current} / ${head}` : `Schema ${current} / ${head}`;
      }
      return zh ? "数据库就绪" : "Database ready";
    }
    case "storage": {
      if (check.status === "unavailable") return zh ? "文件存储当前不可用" : "File storage unavailable";
      const range = s.rangeVerified === true ? (zh ? "，支持分段读取" : ", range read verified") : "";
      return (zh ? "文件存储可达" : "File storage reachable") + range;
    }
    case "multipart_control_plane": {
      if (check.status === "unavailable") return zh ? "依赖存储不可用" : "Unavailable while storage is unreachable";
      if (s.supported === false) return zh ? "仅支持普通上传" : "Standard uploads only";
      const active = typeof s.activeSessions === "number" ? s.activeSessions : 0;
      return zh ? `可用，进行中会话 ${active} 个` : `Available (${active} active sessions)`;
    }
    case "backup_freshness": {
      if (check.status === "unverified") return zh ? "尚未配置本地备份记录" : "No local backup record configured";
      if (check.status === "unavailable") return zh ? "备份过旧或记录无效" : "Backup overdue or record invalid";
      const age = typeof s.ageHours === "number" ? s.ageHours : null;
      return age === null
        ? (zh ? "最近备份已核验" : "Latest backup verified")
        : (zh ? `最近备份距今 ${age} 小时` : `Latest backup ${age}h ago`);
    }
    case "host_resources": {
      const parts: string[] = [];
      if (typeof s.processRssMiB === "number") parts.push(zh ? `进程内存 ${s.processRssMiB} MiB` : `Process ${s.processRssMiB} MiB`);
      if (typeof s.diskFreeMiB === "number") parts.push(zh ? `可用磁盘 ${s.diskFreeMiB} MiB` : `Disk free ${s.diskFreeMiB} MiB`);
      if (typeof s.oomKills === "number" && s.oomKills > 0) parts.push(zh ? `内存溢出 ${s.oomKills} 次` : `OOM kills: ${s.oomKills}`);
      return parts.join(" · ") || (zh ? "资源处于安全范围内" : "Within safe bounds");
    }
    case "tls_certificate": {
      if (check.code === "tls_not_applicable_local") return zh ? "本地 HTTP 环境无需证书" : "Local HTTP environment";
      if (check.code === "tls_managed_externally") return zh ? "由外部反向代理托管证书" : "Managed by external reverse proxy";
      if (typeof s.daysRemaining === "number") return zh ? `证书剩余 ${s.daysRemaining} 天` : `${s.daysRemaining} days remaining`;
      return zh ? "证书不可读或无效" : "Certificate unreadable or invalid";
    }
  }
}

function formatLogicalBytes(bytes: number, language: Language): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"] as const;
  let value = bytes / 1024;
  let unit = units[0] as string;
  for (let i = 1; i < units.length && value >= 1024; i++) {
    value /= 1024;
    unit = units[i]!;
  }
  return `${new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(value)} ${unit}`;
}

function quotaStatusKey(status: QuotaStatus) {
  switch (status) {
    case "configured": return "storageStats.quotaConfigured" as const;
    case "unknown": return "storageStats.quotaUnknown" as const;
    case "unconfigured": return "storageStats.quotaUnconfigured" as const;
  }
}

function describeStorageBucketLine(stats: DomainStorageStats, language: Language): string {
  const zh = language === "zh-CN";
  const parts = [
    zh
      ? `有效 ${stats.states.active.fileCount} 份（${formatLogicalBytes(stats.totals.activeKnownBytes, language)}）`
      : `${stats.states.active.fileCount} active (${formatLogicalBytes(stats.totals.activeKnownBytes, language)})`,
  ];
  if (stats.states.pendingUpload.fileCount > 0) {
    parts.push(zh ? `待完成上传 ${stats.states.pendingUpload.fileCount}` : `${stats.states.pendingUpload.fileCount} pending`);
  }
  if (stats.states.deleted.fileCount > 0) {
    parts.push(zh ? `回收站 ${stats.states.deleted.fileCount}` : `${stats.states.deleted.fileCount} in recycle`);
  }
  if (stats.states.purging.fileCount > 0) {
    parts.push(zh ? `清理中 ${stats.states.purging.fileCount}` : `${stats.states.purging.fileCount} purging`);
  }
  if (stats.totals.unknownSizeCount > 0) {
    parts.push(zh ? `未知大小 ${stats.totals.unknownSizeCount} 份` : `${stats.totals.unknownSizeCount} unknown size`);
  }
  return parts.join(" · ");
}

function SystemStatusPanel({ api }: { api: AcademicCloudApi }) {
  const { language, t } = useLanguage();
  const [report, setReport] = useState<SystemStatusReport | null>(null);
  const [storageStats, setStorageStats] = useState<SystemStorageStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!api.getSystemStatus) {
      setLoading(false);
      setReport(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [next, nextStats] = await Promise.all([
        api.getSystemStatus(signal),
        api.getAdminStorageStats ? api.getAdminStorageStats(signal).catch(() => null) : Promise.resolve(null),
      ]);
      if (!signal?.aborted) {
        setReport(next);
        setStorageStats(nextStats);
      }
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "AbortError") return;
      if (!signal?.aborted) setError(caught);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const checkedText = formatDateTime(report?.checkedAt ?? null, language);
  const lastAllHealthyText = formatDateTime(report?.lastAllHealthyAt ?? null, language);

  return (
    <div className="owner-administration-panel system-status-body">
      <div className="system-status-header">
        <div className="system-status-summary">
          <div>
            <strong>{t("systemStatus.overall")}</strong>{" "}
            {report && (
              <span className={`system-status-badge system-status-badge--${report.overallStatus}`}>
                {t(statusLevelKey(report.overallStatus))}
              </span>
            )}
          </div>
          {checkedText && (
            <span className="system-status-meta">
              {t("systemStatus.lastChecked")}: {checkedText}
              {" · "}
              {t("systemStatus.lastHealthy")}: {lastAllHealthyText ?? t("systemStatus.neverHealthy")}
            </span>
          )}
        </div>
        <button
          className="button button--small button--quiet"
          type="button"
          disabled={loading}
          onClick={() => void load()}
        >
          {loading ? t("systemStatus.checking") : t("systemStatus.refresh")}
        </button>
      </div>

      {error !== null && (
        <div className="banner banner--error" role="alert">
          <span>{describeError(error, language)}</span>
        </div>
      )}

      {loading && !report ? (
        <LoadingRows />
      ) : report ? (
        <div className="account-administration-list">
          {report.checks.map((check) => {
            const healthyAt = formatDateTime(check.lastHealthyAt, language);
            return (
              <article className="account-administration-row" key={check.id} data-dependency-id={check.id}>
                <div className="system-status-row-main">
                  <span className="system-status-row-title">{t(dependencyItemKey(check.id))}</span>
                  <span className="system-status-meta">
                    {describeDependencyDetail(check, language)}
                    {healthyAt ? ` · ${t("systemStatus.lastHealthy")}: ${healthyAt}` : ""}
                  </span>
                </div>
                <span className={`system-status-badge system-status-badge--${check.status}`}>
                  {t(statusLevelKey(check.status))}
                </span>
              </article>
            );
          })}
        </div>
      ) : null}

      {storageStats && (
        <section aria-label={t("storageStats.heading")}>
          <h4>{t("storageStats.heading")}</h4>
          <div className="account-administration-list">
            <article className="account-administration-row" data-storage-scope="library">
              <div className="system-status-row-main">
                <span className="system-status-row-title">{t("storageStats.library")}</span>
                <span className="system-status-meta">{describeStorageBucketLine(storageStats.libraryDomains, language)}</span>
              </div>
              <span className="system-status-meta">{t(quotaStatusKey(storageStats.libraryDomains.quota.status))}</span>
            </article>
            <article className="account-administration-row" data-storage-scope="accounts">
              <div className="system-status-row-main">
                <span className="system-status-row-title">{t("storageStats.accounts")}</span>
                <span className="system-status-meta">{describeStorageBucketLine(storageStats.accountDomains, language)}</span>
              </div>
              <span className="system-status-meta">{t(quotaStatusKey(storageStats.accountDomains.quota.status))}</span>
            </article>
          </div>
        </section>
      )}
    </div>
  );
}
