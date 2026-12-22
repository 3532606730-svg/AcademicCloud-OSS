import { desktopHost } from "./desktop-host.ts";

/** External metadata may come from an arbitrary imported bibliography. Never navigate to a capability or an app route. */
export function sourcePageUrl(value: string | null | undefined): string | null {
  if (!value || !/^https?:\/\//iu.test(value) || /[\u0000-\u0020\u007f\\]/u.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.origin === window.location.origin) return null;
    for (const key of url.searchParams.keys()) {
      if (/^(?:access[_-]?token|token|api[_-]?key|password|signature|x-(?:amz|oss|goog)-signature)$/iu.test(key)) return null;
    }
    return url.href;
  } catch { return null; }
}

export function BibliographySourceLink({ url, zh, label, className }: {
  url: string | null | undefined; zh: boolean; label?: string | undefined; className?: string;
}) {
  const href = sourcePageUrl(url);
  if (!href) return label ? <bdi>{label}</bdi> : null;
  // Electron opens only HTTPS links in the system browser. Preserve older HTTP locators as selectable text.
  if (desktopHost() && href.startsWith("http:")) return <bdi>{label && label + " · "}{href}</bdi>;
  return <a href={href} className={className} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
    {label ?? (zh ? "打开来源页" : "Open source page")}
  </a>;
}
