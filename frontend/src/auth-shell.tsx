import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { DriveClient, ApiError, type AcademicCloudApi, type Account } from "./api.ts";
import { describeError } from "./i18n.ts";
import { LanguageSwitch, useLanguage } from "./i18n-react.tsx";

type AuthState =
  | { phase: "checking" }
  | { phase: "anonymous"; message?: unknown }
  | { phase: "authenticated"; account: Account; api: AcademicCloudApi };

function takeInvitationTokenFromLocation(): string | null {
  const match = /^#\/invite\/([A-Za-z0-9_-]{43})$/.exec(window.location.hash);
  if (!match) return null;
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  return match[1]!;
}

function takeCredentialResetTokenFromLocation(): string | null {
  const match = /^#\/reset\/([A-Za-z0-9_-]{43})$/.exec(window.location.hash);
  if (!match) return null;
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  return match[1]!;
}

const createDriveApi = (options: ConstructorParameters<typeof DriveClient>[0]) => new DriveClient(options);

export function AuthShell({ api: injectedApi, createApi = createDriveApi, productName = "AcademicCloud", loginFooter, children }: {
  api: AcademicCloudApi | undefined;
  createApi?: (options: { onUnauthorized: () => void }) => AcademicCloudApi;
  productName?: string;
  loginFooter?: ReactNode;
  children: (gate: { account: Account; api: AcademicCloudApi; onSignedOut: (message?: string | ApiError) => void }) => ReactNode;
}) {
  const [auth, setAuth] = useState<AuthState>({ phase: "checking" });
  const [invitationToken, setInvitationToken] = useState<string | null>(takeInvitationTokenFromLocation);
  const [credentialResetToken, setCredentialResetToken] = useState<string | null>(takeCredentialResetTokenFromLocation);
  const [credentialResetComplete, setCredentialResetComplete] = useState(false);
  const api = useMemo(
    () =>
      injectedApi ??
      createApi({
        // The raw error object is stored; LoginView localizes it at render
        // time, so a later language switch re-renders it correctly.
        onUnauthorized: () => setAuth({ phase: "anonymous", message: new ApiError(401, "authentication_required") }),
      }),
    [createApi, injectedApi],
  );

  useEffect(() => {
    if (credentialResetToken) return;
    const controller = new AbortController();
    api.getSession(controller.signal).then(
      (account) => { if (!controller.signal.aborted) setAuth({ phase: "authenticated", account, api }); },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (!(error instanceof DOMException && error.name === "AbortError")) {
          setAuth({
            phase: "anonymous",
            ...(error instanceof ApiError && error.status === 401 ? {} : { message: error }),
          });
        }
      },
    );
    return () => controller.abort();
  }, [api, credentialResetToken]);

  if (credentialResetToken) {
    return (
      <CredentialResetView
        api={api}
        token={credentialResetToken}
        onCancel={() => setCredentialResetToken(null)}
        onComplete={() => {
          setCredentialResetToken(null);
          setCredentialResetComplete(true);
          setAuth({ phase: "anonymous" });
        }}
      />
    );
  }

  if (auth.phase === "checking" || (auth.phase === "authenticated" && auth.api !== api)) {
    return <LoadingScreen />;
  }

  if (auth.phase === "anonymous") {
    if (invitationToken) {
      return (
        <RegistrationView
          api={api}
          inviteToken={invitationToken}
          onCancel={() => setInvitationToken(null)}
          onRegistered={() => setInvitationToken(null)}
        />
      );
    }
    return (
      <LoginView
        api={api}
        productName={productName}
        footer={loginFooter}
        resetComplete={credentialResetComplete}
        {...(auth.message === undefined ? {} : { initialError: auth.message })}
        onAuthenticated={(account) => setAuth({ phase: "authenticated", account, api })}
      />
    );
  }

  return children({ account: auth.account, api, onSignedOut: (message) => setAuth({
    phase: "anonymous", ...(message ? { message } : {}),
  }) });
}

function CredentialResetView({
  api,
  token,
  onCancel,
  onComplete,
}: {
  api: AcademicCloudApi;
  token: string;
  onCancel: () => void;
  onComplete: () => void;
}) {
  const { language, t } = useLanguage();
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (password !== confirmation) {
      setError(new ApiError(400, "password_mismatch"));
      return;
    }
    setSubmitting(true);
    try {
      await api.redeemCredentialReset(token, password);
      setPassword("");
      setConfirmation("");
      onComplete();
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="login-shell">
      <section className="login-card" aria-labelledby="credential-reset-title">
        <h1 className="brand" id="credential-reset-title"><span>AC</span> {t("credentialReset.title")}</h1>
        {error !== null && <div className="alert alert--error" role="alert">{describeError(error, language)}</div>}
        <form onSubmit={(event) => void submit(event)}>
          <label htmlFor="credential-reset-password">{t("credentialReset.newPassword")}</label>
          <input id="credential-reset-password" type="password" autoComplete="new-password" minLength={12} maxLength={1024} value={password} onChange={(event) => setPassword(event.target.value)} required autoFocus />
          <label htmlFor="credential-reset-confirm">{t("credentialReset.confirmPassword")}</label>
          <input id="credential-reset-confirm" type="password" autoComplete="new-password" minLength={12} maxLength={1024} value={confirmation} onChange={(event) => setConfirmation(event.target.value)} required />
          <button className="button button--primary button--wide" type="submit" disabled={submitting}>{submitting ? t("credentialReset.submitting") : t("credentialReset.submit")}</button>
          <button className="button button--quiet button--wide" type="button" onClick={onCancel} disabled={submitting}>{t("credentialReset.cancel")}</button>
        </form>
        <div className="login-language"><LanguageSwitch labelled /></div>
      </section>
    </main>
  );
}

function RegistrationView({
  api,
  inviteToken,
  onCancel,
  onRegistered,
}: {
  api: AcademicCloudApi;
  inviteToken: string;
  onCancel: () => void;
  onRegistered: () => void;
}) {
  const { language, t } = useLanguage();
  const [loginName, setLoginName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (password !== confirmation) {
      setError(new ApiError(400, "password_mismatch"));
      return;
    }
    setSubmitting(true);
    try {
      await api.registerMember(inviteToken, loginName, password);
      setPassword("");
      setConfirmation("");
      onRegistered();
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="login-shell">
      <section className="login-card" aria-labelledby="registration-title">
        <h1 className="brand" id="registration-title"><span>AC</span> {t("registration.title")}</h1>
        {error !== null && <div className="alert alert--error" role="alert">{describeError(error, language)}</div>}
        <form onSubmit={(event) => void submit(event)}>
          <label htmlFor="registration-name">{t("login.nameLabel")}</label>
          <input id="registration-name" autoComplete="username" value={loginName} onChange={(event) => setLoginName(event.target.value)} required autoFocus />
          <label htmlFor="registration-password">{t("login.passwordLabel")}</label>
          <input id="registration-password" type="password" autoComplete="new-password" minLength={12} value={password} onChange={(event) => setPassword(event.target.value)} required />
          <label htmlFor="registration-confirm">{t("registration.confirmPassword")}</label>
          <input id="registration-confirm" type="password" autoComplete="new-password" minLength={12} value={confirmation} onChange={(event) => setConfirmation(event.target.value)} required />
          <button className="button button--primary button--wide" type="submit" disabled={submitting}>{submitting ? t("registration.submitting") : t("registration.submit")}</button>
          <button className="button button--quiet button--wide" type="button" onClick={onCancel}>{t("registration.cancel")}</button>
        </form>
        <div className="login-language"><LanguageSwitch labelled /></div>
      </section>
    </main>
  );
}

function LoadingScreen() {
  const { t } = useLanguage();
  return (
    <main className="centered-shell" aria-busy="true">
      <div className="loading-mark" aria-hidden="true">AC</div>
      <p role="status">{t("app.loading")}</p>
    </main>
  );
}

function LoginView({
  api,
  productName,
  footer,
  initialError,
  resetComplete,
  onAuthenticated,
}: {
  api: AcademicCloudApi;
  productName: string;
  footer?: ReactNode;
  initialError?: unknown;
  resetComplete?: boolean;
  onAuthenticated: (account: Account) => void;
}) {
  const { language, t } = useLanguage();
  const [loginName, setLoginName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<unknown>(initialError ?? null);
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      onAuthenticated(await api.login(loginName, password));
    } catch (caught: unknown) {
      setError(caught);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="login-shell">
      <section className="login-card" aria-labelledby="brand-title">
        <h1 className="brand" id="brand-title"><span>AC</span> {productName}</h1>
        {resetComplete && <div className="alert alert--success" role="status">{t("credentialReset.complete")}</div>}
        {error === "device_signed_out"
          ? <div className="alert" role="status">{language === "zh-CN" ? "已退出此设备。云端会话是否结束尚未确认。"
            : "Signed out on this device. Cloud sign-out could not be confirmed."}</div>
          : error !== null && <div className="alert alert--error" role="alert">{describeError(error, language)}</div>}
        <form onSubmit={(event) => void submit(event)}>
          <label htmlFor="login-name">{t("login.nameLabel")}</label>
          <input
            id="login-name"
            name="loginName"
            autoComplete="username"
            value={loginName}
            onChange={(event) => setLoginName(event.target.value)}
            required
            autoFocus
          />
          <label htmlFor="login-password">{t("login.passwordLabel")}</label>
          <input
            id="login-password"
            name="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
          <button className="button button--primary button--wide" type="submit" disabled={submitting}>
            {submitting ? t("login.submitting") : t("login.submit")}
          </button>
        </form>
        <p className="login-help">{t("credentialReset.loginHint")}</p>
        {footer}
        <div className="login-language">
          <LanguageSwitch labelled />
        </div>
      </section>
    </main>
  );
}
