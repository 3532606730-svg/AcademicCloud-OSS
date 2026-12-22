import { useEffect, useState, type FormEvent } from "react";

import type { AcademicCloudApi, Announcement, AnnouncementInput } from "./api.ts";
import { describeError, formatDate } from "./i18n.ts";
import { useLanguage } from "./i18n-react.tsx";

export function AnnouncementFeed({
  api,
  revision,
  showStatus = false,
}: {
  api: AcademicCloudApi;
  revision: number;
  showStatus?: boolean;
}) {
  const { language, t } = useLanguage();
  const [announcements, setAnnouncements] = useState<Announcement[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    setAnnouncements(null);
    api.listAnnouncements(controller.signal).then(
      (items) => { if (!controller.signal.aborted) setAnnouncements(items); },
      (caught: unknown) => {
        if (!controller.signal.aborted) setError(caught);
      },
    );
    return () => controller.abort();
  }, [api, retry, revision]);

  if (error !== null) {
    return (
      <div className="alert alert--error announcement-feed-error" role="alert">
        {describeError(error, language)}
        <button type="button" onClick={() => setRetry((value) => value + 1)}>{t("announcements.retry")}</button>
      </div>
    );
  }
  if (announcements === null) return showStatus ? <p role="status" aria-busy="true">{t("shared.loadingItems")}</p> : null;
  if (announcements.length === 0) return showStatus ? <p>{t("announcements.none")}</p> : null;

  return (
    <section className="announcement-feed" aria-labelledby="announcement-feed-title">
      <h2 id="announcement-feed-title" className="visually-hidden">{t("announcements.current")}</h2>
      {announcements.map((announcement) => (
        <article
          key={announcement.id}
          className={`announcement announcement--${announcement.severity}`}
          aria-label={t("announcements.itemAria", { severity: t(severityKey(announcement.severity)), title: announcement.title })}
        >
          <details open={announcement.severity === "critical"}>
          <summary className="announcement-heading">
            <span className="announcement-severity">{t(severityKey(announcement.severity))}</span>
            <h3>{announcement.title}</h3>
          </summary>
          <p>{announcement.body}</p>
          {announcement.linkUrl !== null && (
            <a href={announcement.linkUrl} target="_blank" rel="noopener noreferrer">{t("announcements.openLink")}</a>
          )}
          </details>
        </article>
      ))}
    </section>
  );
}

const EMPTY_INPUT: AnnouncementInput = {
  title: "",
  body: "",
  severity: "info",
  linkUrl: null,
  expiresAt: null,
};

function severityKey(severity: Announcement["severity"]) {
  switch (severity) {
    case "info": return "announcements.info" as const;
    case "warning": return "announcements.warning" as const;
    case "critical": return "announcements.critical" as const;
  }
}

function toLocalDateTime(iso: string | null): string {
  if (iso === null) return "";
  const date = new Date(iso);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function toIsoDateTime(local: string): string | null {
  if (!local) return null;
  const date = new Date(local);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function sortAnnouncements(items: Announcement[]): Announcement[] {
  return [...items].sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
}

export function AnnouncementAdministrationPanel({
  api,
  onChanged,
}: {
  api: AcademicCloudApi;
  onChanged: () => void;
}) {
  const { language, t } = useLanguage();
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [form, setForm] = useState<AnnouncementInput>(EMPTY_INPUT);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let live = true;
    api.listAllAnnouncements().then(
      (items) => { if (live) setAnnouncements(items); },
      (caught: unknown) => { if (live) setError(caught); },
    ).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [api]);

  function startCreate() {
    setEditingId(null);
    setForm(EMPTY_INPUT);
    setError(null);
  }

  function startEdit(announcement: Announcement) {
    setEditingId(announcement.id);
    setForm({
      title: announcement.title,
      body: announcement.body,
      severity: announcement.severity,
      linkUrl: announcement.linkUrl,
      expiresAt: announcement.expiresAt,
    });
    setError(null);
  }

  function replace(updated: Announcement) {
    setAnnouncements((current) => sortAnnouncements([updated, ...current.filter((item) => item.id !== updated.id)]));
    onChanged();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusyId(editingId ?? "create");
    setError(null);
    try {
      const updated = editingId === null
        ? await api.createAnnouncement(form)
        : await api.updateAnnouncement(editingId, form);
      replace(updated);
      startCreate();
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusyId(null);
    }
  }

  async function changePublication(announcement: Announcement) {
    setBusyId(`publication-${announcement.id}`);
    setError(null);
    try {
      replace(announcement.isActive
        ? await api.unpublishAnnouncement(announcement.id)
        : await api.publishAnnouncement(announcement.id));
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusyId(null);
    }
  }

  async function remove(announcement: Announcement) {
    if (!window.confirm(t("announcements.deleteConfirm", { title: announcement.title }))) return;
    setBusyId(`delete-${announcement.id}`);
    setError(null);
    try {
      await api.deleteAnnouncement(announcement.id);
      setAnnouncements((current) => current.filter((item) => item.id !== announcement.id));
      if (editingId === announcement.id) startCreate();
      onChanged();
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setBusyId(null);
    }
  }

  return (
      <div className="announcement-administration-body owner-administration-panel">
        {error !== null && <div className="alert alert--error" role="alert">{describeError(error, language)}</div>}
        <form className="announcement-form" onSubmit={(event) => void submit(event)}>
          <div className="announcement-form-heading">
            <h3>{editingId === null ? t("announcements.create") : t("announcements.edit")}</h3>
            {editingId !== null && <button className="button button--quiet button--small" type="button" disabled={busyId !== null} onClick={startCreate}>{t("announcements.cancelEdit")}</button>}
          </div>
          <label htmlFor="announcement-title">{t("announcements.title")}</label>
          <input id="announcement-title" maxLength={200} required value={form.title} onChange={(event) => setForm((current) => ({ ...current, title: event.target.value }))} />
          <label htmlFor="announcement-body">{t("announcements.body")}</label>
          <textarea id="announcement-body" maxLength={4000} required rows={5} value={form.body} onChange={(event) => setForm((current) => ({ ...current, body: event.target.value }))} />
          <div className="announcement-form-grid">
            <label htmlFor="announcement-severity">
              {t("announcements.severity")}
              <select id="announcement-severity" value={form.severity} onChange={(event) => setForm((current) => ({ ...current, severity: event.target.value as Announcement["severity"] }))}>
                <option value="info">{t("announcements.info")}</option>
                <option value="warning">{t("announcements.warning")}</option>
                <option value="critical">{t("announcements.critical")}</option>
              </select>
            </label>
            <label htmlFor="announcement-expires">
              {t("announcements.expiresAt")}
              <input id="announcement-expires" type="datetime-local" value={toLocalDateTime(form.expiresAt)} onChange={(event) => setForm((current) => ({ ...current, expiresAt: toIsoDateTime(event.target.value) }))} />
            </label>
          </div>
          <label htmlFor="announcement-link">{t("announcements.link")}</label>
          <input id="announcement-link" type="url" inputMode="url" placeholder="https://" value={form.linkUrl ?? ""} onChange={(event) => setForm((current) => ({ ...current, linkUrl: event.target.value || null }))} />
          <button className="button button--primary" type="submit" disabled={busyId !== null}>{editingId === null ? t("announcements.create") : t("announcements.save")}</button>
        </form>

        <section aria-labelledby="announcement-list-title">
          <h3 id="announcement-list-title">{t("announcements.all")}</h3>
          {loading ? <p aria-busy="true">{t("shared.loadingItems")}</p> : announcements.length === 0 ? (
            <p className="account-administration-empty">{t("announcements.none")}</p>
          ) : (
            <div className="announcement-administration-list">
              {announcements.map((announcement) => (
                <article className="announcement-administration-row" key={announcement.id}>
                  <div>
                    <strong>{announcement.title}</strong>
                    <span>{t(severityKey(announcement.severity))} · {announcement.isActive ? t("announcements.active") : t("announcements.inactive")}</span>
                    {announcement.publishedAt && <span>{t("announcements.published", { date: formatDate(announcement.publishedAt, language) })}</span>}
                    {announcement.expiresAt && <span>{t("announcements.expires", { date: formatDate(announcement.expiresAt, language) })}</span>}
                  </div>
                  <div className="announcement-row-actions">
                    <button className="button button--small" type="button" disabled={busyId !== null} onClick={() => startEdit(announcement)}>{t("announcements.edit")}</button>
                    <button className={announcement.isActive ? "button button--small button--danger" : "button button--small"} type="button" disabled={busyId !== null} onClick={() => void changePublication(announcement)}>
                      {announcement.isActive ? t("announcements.unpublish") : t("announcements.publish")}
                    </button>
                    <button className="button button--small button--danger" type="button" disabled={busyId !== null} onClick={() => void remove(announcement)}>{t("announcements.delete")}</button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
  );
}
