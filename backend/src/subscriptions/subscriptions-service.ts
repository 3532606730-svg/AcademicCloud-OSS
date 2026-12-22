import { subscriptionSettings } from "../research-sources/federated-defaults.js";
import { randomUUID } from "node:crypto";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { SourceEgressPort, SourceHttpsClient, SourceRequestScope } from "../research-sources/ports.js";
import type { ResearchSourcesService } from "../research-sources/service.js";
import type { ResearchProjectsService } from "../manuscripts/projects-service.js";
import type { ChangeHistoryService } from "../workspace/change-history-service.js";

export type SubscriptionKind = "scholar" | "keyword" | "journal" | "publisher" | "institution" | "rss_feed" | "database_query";
export type SubscriptionTriageStatus = "unread" | "inbox" | "project" | "dismissed";

export interface AcademicSubscription {
  readonly id: string;
  readonly accountId: string;
  readonly title: string;
  readonly kind: SubscriptionKind;
  readonly queryOrUrl: string;
  readonly sourceKeys: readonly string[];
  readonly checkIntervalMinutes: number;
  readonly active: boolean;
  readonly maxLlmCostUsd: number;
  readonly targetProjectId: string | null;
  readonly lastCheckedAt: string | null;
  readonly lastStatus: string;
  readonly lastError: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AcademicSubscriptionItem {
  readonly id: string;
  readonly subscriptionId: string;
  readonly dedupKey: string;
  readonly title: string;
  readonly creators: readonly string[];
  readonly publishedDate: string | null;
  readonly container: string | null;
  readonly doi: string | null;
  readonly url: string | null;
  readonly snippet: string;
  readonly sourceLabel: string;
  readonly relevanceNote: string;
  readonly triageStatus: SubscriptionTriageStatus;
  readonly triagedInboxId: string | null;
  readonly triagedProjectSourceId: string | null;
  readonly discoveredAt: string;
}

const FEED_PARSER = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", processEntities: false, parseTagValue: false, trimValues: true });

function clean(v: unknown, max = 500): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/<[^>]+>/gu, " ").replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/gu, " ").trim().normalize("NFC");
  return s ? s.slice(0, max).trimEnd() : null;
}

export interface ParsedFeedItem {
  readonly dedupKey: string;
  readonly title: string;
  readonly creators: readonly string[];
  readonly publishedDate: string | null;
  readonly container: string | null;
  readonly doi: string | null;
  readonly url: string | null;
  readonly snippet: string;
}

/** Parses RSS 2.0 and Atom 1.0 feeds safely with XXE/entity expansion disabled. */
export function parseRssOrAtomFeed(xmlBody: Buffer): ParsedFeedItem[] {
  const xml = new TextDecoder("utf-8", { fatal: false }).decode(xmlBody);
  if (XMLValidator.validate(xml) !== true) throw new Error("invalid_feed");
  const parsed = FEED_PARSER.parse(xml) as Record<string, unknown>;
  const out: ParsedFeedItem[] = [];
  const seen = new Set<string>();

  // RSS 2.0: rss.channel.item
  const rss = parsed.rss as { channel?: { title?: string; item?: unknown } } | undefined;
  if (rss && typeof rss === "object" && rss.channel !== undefined) {
    const channelTitle = clean(rss.channel.title, 200);
    const items = Array.isArray(rss.channel.item) ? rss.channel.item : rss.channel.item ? [rss.channel.item] : [];
    for (const raw of items.slice(0, 50)) {
      if (typeof raw !== "object" || raw === null) continue;
      const it = raw as Record<string, unknown>;
      const title = clean(it.title, 500);
      const url = clean(it.link, 2000);
      const guid = clean(typeof it.guid === "object" && it.guid !== null ? (it.guid as Record<string, unknown>)["#text"] : it.guid, 256);
      if (!title) continue;
      const dedupKey = (guid ?? url ?? `rss:${title.toLowerCase().slice(0, 120)}`).slice(0, 250);
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      const creator = clean(it["dc:creator"] ?? it.author, 160);
      const snippet = clean(it.description ?? it["content:encoded"], 2000) ?? "";
      out.push({ dedupKey, title, creators: creator ? [creator] : [], publishedDate: clean(it.pubDate, 40), container: channelTitle, doi: null, url, snippet });
    }
    return out;
  }

  // Atom 1.0: feed.entry
  const feed = parsed.feed as { title?: string; entry?: unknown } | undefined;
  if (feed !== undefined) {
    const feedTitle = clean(typeof feed.title === "object" && feed.title !== null ? (feed.title as Record<string, unknown>)["#text"] : feed.title, 200);
    const entries = Array.isArray(feed.entry) ? feed.entry : feed.entry ? [feed.entry] : [];
    for (const raw of entries.slice(0, 50)) {
      if (typeof raw !== "object" || raw === null) continue;
      const e = raw as Record<string, unknown>;
      const title = clean(typeof e.title === "object" && e.title !== null ? (e.title as Record<string, unknown>)["#text"] : e.title, 500);
      if (!title) continue;
      const links = Array.isArray(e.link) ? e.link : [e.link];
      const linkObj = links.find((link) => typeof link === "object" && link !== null && ((link as Record<string, unknown>)["@_rel"] ?? "alternate") === "alternate") ?? links[0];
      const url = clean(typeof linkObj === "object" && linkObj !== null ? (linkObj as Record<string, unknown>)["@_href"] : linkObj, 2000);
      const id = clean(e.id, 256);
      const dedupKey = (id ?? url ?? `atom:${title.toLowerCase().slice(0, 120)}`).slice(0, 250);
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      const rawAuthors = Array.isArray(e.author) ? e.author : e.author ? [e.author] : [];
      const creators = rawAuthors.map((a) => clean(typeof a === "object" && a !== null ? (a as Record<string, unknown>).name : a, 160)).filter((x): x is string => x !== null).slice(0, 20);
      const summary = e.summary ?? e.content;
      const snippet = clean(typeof summary === "object" && summary !== null ? (summary as Record<string, unknown>)["#text"] : summary, 2000) ?? "";
      out.push({ dedupKey, title, creators, publishedDate: clean(e.published ?? e.updated, 40), container: feedTitle, doi: null, url, snippet });
    }
    return out;
  }
  throw new Error("invalid_feed");
}

function parseArr(raw: string): string[] {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; }
}

export class AcademicSubscriptionsService {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly researchSources: Pick<ResearchSourcesService, "federatedSearch">,
    private readonly egress: SourceEgressPort,
    private readonly client: SourceHttpsClient,
    private readonly projects?: Pick<ResearchProjectsService, "addFilelessSource">,
    private readonly changeHistory?: ChangeHistoryService,
    private readonly now: () => Date = () => new Date(),
    private readonly clock: () => number = Date.now,
  ) {}

  list(accountId: string): AcademicSubscription[] {
    const rows = this.database
      .prepare("SELECT * FROM academic_subscriptions WHERE account_id = ? AND archived_at IS NULL ORDER BY active DESC, updated_at DESC")
      .all(accountId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id), accountId: String(r.account_id), title: String(r.title), kind: r.kind as SubscriptionKind,
      queryOrUrl: String(r.query_or_url), sourceKeys: parseArr(String(r.source_keys_json)),
      checkIntervalMinutes: Number(r.check_interval_minutes), active: Number(r.active) === 1,
      maxLlmCostUsd: Number(r.max_llm_cost_usd), targetProjectId: r.target_project_id ? String(r.target_project_id) : null,
      lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : null,
      lastStatus: String(r.last_status), lastError: r.last_error ? String(r.last_error) : null,
      revision: Number(r.revision), createdAt: String(r.created_at), updatedAt: String(r.updated_at),
    }));
  }

  create(accountId: string, input: {
    title: string; kind: SubscriptionKind; queryOrUrl: string; sourceKeys?: readonly string[];
    checkIntervalMinutes?: number; maxLlmCostUsd?: number; targetProjectId?: string | null; actorKind?: "human" | "agent";
  }): { subscription: AcademicSubscription; changeId: string | null } {
    return this.database.transaction(() => {
      const title = input.title?.trim();
      const queryOrUrl = input.queryOrUrl?.trim();
      if (!title || !queryOrUrl || title.length > 240 || queryOrUrl.length > 2048) throw new Error("invalid_input");
      if (input.kind === "rss_feed" && !/^https:\/\//iu.test(queryOrUrl)) throw new Error("invalid_input");
      if (!["scholar", "keyword", "journal", "publisher", "institution", "rss_feed", "database_query"].includes(input.kind)) throw new Error("invalid_input");
      if ((input.checkIntervalMinutes != null && !Number.isSafeInteger(input.checkIntervalMinutes)) || !Number.isFinite(input.maxLlmCostUsd ?? 0) || !Array.isArray(input.sourceKeys ?? [])) throw new Error("invalid_input");
      if (input.targetProjectId && !this.database.prepare("SELECT 1 FROM research_projects WHERE id = ? AND account_id = ? AND archived_at IS NULL AND status <> 'archived'").get(input.targetProjectId, accountId)) throw new Error("not_found");
      const { selected, interval } = subscriptionSettings(input.sourceKeys, input.checkIntervalMinutes ?? undefined);
      const maxCost = Math.max(0, Math.min(10, input.maxLlmCostUsd ?? 0));
      const id = `sub_${randomUUID().replace(/-/gu, "")}`;
      const ts = this.now().toISOString();
      this.database.prepare(`
        INSERT INTO academic_subscriptions
          (id, account_id, title, kind, query_or_url, source_keys_json, check_interval_minutes, active, max_llm_cost_usd, target_project_id, last_status, revision, created_at, updated_at, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'never_run', 1, ?, ?, NULL)
      `).run(id, accountId, title, input.kind, queryOrUrl, JSON.stringify(selected),
        interval, maxCost, input.targetProjectId ?? null, ts, ts);
      const subscription = this.list(accountId).find((s) => s.id === id)!;
      const chg = this.changeHistory?.record({
        accountId, entityType: "subscription", entityId: id, actionKind: "create",
        summary: `创建学术订阅：${title}`, actorKind: input.actorKind ?? "human", after: subscription,
      });
      return { subscription, changeId: chg?.id ?? null };
    }).immediate();
  }

  setActive(accountId: string, subscriptionId: string, active: boolean): AcademicSubscription {
    return this.database.transaction(() => {
      if (typeof active !== "boolean") throw new Error("invalid_input");
      const existing = this.list(accountId).find((s) => s.id === subscriptionId);
      if (!existing) throw new Error("not_found");
      const ts = this.now().toISOString();
      this.database.prepare("UPDATE academic_subscriptions SET active = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND account_id = ?")
        .run(active ? 1 : 0, ts, subscriptionId, accountId);
      this.changeHistory?.record({
        accountId, entityType: "subscription", entityId: subscriptionId, actionKind: "update",
        summary: `${active ? "恢复" : "暂停"}订阅：${existing.title}`, actorKind: "human",
        before: { active: existing.active }, after: { active },
      });
      return this.list(accountId).find((s) => s.id === subscriptionId)!;
    }).immediate();
  }

  /** Fetches new items with ZERO unauthorized LLM spend (deterministic API / RSS polling + dedup). */
  async checkNow(accountId: string, subscriptionId: string, signal: AbortSignal): Promise<{ newItems: number; totalItems: number; status: string }> {
    const sub = this.list(accountId).find((s) => s.id === subscriptionId);
    if (!sub) throw new Error("not_found");
    if (!sub.active) throw new Error("invalid_input");
    const ts = this.now().toISOString();
    let discovered: Array<ParsedFeedItem & { sourceLabel: string }> = [];
    let status = "ok";
    let lastError: string | null = null;
    try {
      if (sub.kind === "rss_feed") {
        const url = new URL(sub.queryOrUrl);
        const scope: SourceRequestScope = {
          accountId, sourceAccountId: `sub_${sub.id.slice(0, 32)}`, sourceAccountRevision: sub.revision,
          definitionId: `sub_${sub.id.slice(0, 32)}`, definitionRevision: 1, credentialRevision: 0,
          origin: url.origin, baseUrl: url.origin, path: `${url.pathname}${url.search}`,
          authHeader: null, responseFormat: "feed_xml", deadlineAt: this.clock() + 10_000,
        };
        const target = await this.egress.approve(scope, signal);
        const body = await this.client.get(target, null, signal);
        discovered = parseRssOrAtomFeed(body).map((it) => ({ ...it, sourceLabel: `RSS/Atom (${url.hostname})` }));
      } else {
        const res = await this.researchSources.federatedSearch(accountId, {
          query: sub.queryOrUrl,
          databaseKeys: subscriptionSettings(sub.sourceKeys).databases,
          includeConfiguredSources: true,
          includePublicWeb: false,
          maxResultsPerSource: 10,
        }, signal);
        const { sourcesSucceeded, sourcesQueried } = res.provenanceSummary;
        if (!sourcesSucceeded) throw new Error("sources_unavailable");
        if (sourcesSucceeded < sourcesQueried) {
          status = "partial";
          lastError = "some_sources_unavailable";
        }
        discovered = res.academicDatabaseResults.map((w) => ({
          dedupKey: w.dedupKey,
          title: w.title,
          creators: w.creators,
          publishedDate: w.date,
          container: w.container,
          doi: w.doi,
          url: w.url,
          snippet: w.abstractOrSnippet ?? "",
          sourceLabel: w.matchedSources.map((m) => m.label).join(", ") || "Academic DB",
        }));
      }
    } catch (error) {
      status = "error";
      lastError = error instanceof Error ? error.message.slice(0, 400) : "fetch_failed";
    }

    return this.database.transaction(() => {
      const current = this.database.prepare("SELECT revision FROM academic_subscriptions WHERE id = ? AND account_id = ? AND archived_at IS NULL").get(sub.id, accountId) as { revision: number } | undefined;
      if (!current || current.revision !== sub.revision) throw new Error("concurrent_change");
      let newItems = 0;
      const insert = this.database.prepare(`
        INSERT OR IGNORE INTO academic_subscription_items
          (id, subscription_id, account_id, dedup_key, title, creators_json, published_date, container, doi, url, snippet, source_label, relevance_note, triage_status, discovered_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 'unread', ?, ?)
      `);
      for (const item of discovered) {
        const r = insert.run(
          `sit_${randomUUID().replace(/-/gu, "")}`, sub.id, accountId, item.dedupKey.slice(0, 250),
          item.title.slice(0, 600), JSON.stringify(item.creators.slice(0, 20)),
          item.publishedDate ? item.publishedDate.slice(0, 40) : null,
          item.container ? item.container.slice(0, 400) : null,
          item.doi ? item.doi.slice(0, 256) : null,
          item.url ? item.url.slice(0, 2048) : null,
          item.snippet.slice(0, 4000), item.sourceLabel.slice(0, 120), ts, ts,
        );
        if (r.changes === 1) newItems++;
      }
      this.database.prepare("UPDATE academic_subscriptions SET last_checked_at = ?, last_status = ?, last_error = ?, updated_at = ? WHERE id = ? AND account_id = ?")
        .run(ts, status, lastError, ts, sub.id, accountId);
      const totalItems = Number((this.database.prepare("SELECT COUNT(*) AS c FROM academic_subscription_items WHERE subscription_id = ? AND account_id = ?").get(sub.id, accountId) as { c: number }).c);
      return { newItems, totalItems, status };
    }).immediate();
  }

  listItems(accountId: string, filter: { subscriptionId?: string; triageStatus?: SubscriptionTriageStatus; limit?: number } = {}): AcademicSubscriptionItem[] {
    const clauses = ["account_id = ?", "EXISTS (SELECT 1 FROM academic_subscriptions s WHERE s.id = academic_subscription_items.subscription_id AND s.account_id = academic_subscription_items.account_id AND s.archived_at IS NULL)"];
    const params: unknown[] = [accountId];
    if (filter.subscriptionId) { clauses.push("subscription_id = ?"); params.push(filter.subscriptionId); }
    if (filter.triageStatus) { clauses.push("triage_status = ?"); params.push(filter.triageStatus); }
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const rows = this.database
      .prepare(`SELECT * FROM academic_subscription_items WHERE ${clauses.join(" AND ")} ORDER BY discovered_at DESC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.itemFromRow(r));
  }

  private itemFromRow(r: Record<string, unknown>): AcademicSubscriptionItem {
    return {
      id: String(r.id), subscriptionId: String(r.subscription_id), dedupKey: String(r.dedup_key),
      title: String(r.title), creators: parseArr(String(r.creators_json)),
      publishedDate: r.published_date ? String(r.published_date) : null,
      container: r.container ? String(r.container) : null,
      doi: r.doi ? String(r.doi) : null, url: r.url ? String(r.url) : null,
      snippet: String(r.snippet), sourceLabel: String(r.source_label), relevanceNote: String(r.relevance_note),
      triageStatus: r.triage_status as SubscriptionTriageStatus,
      triagedInboxId: r.triaged_inbox_id ? String(r.triaged_inbox_id) : null,
      triagedProjectSourceId: r.triaged_project_source_id ? String(r.triaged_project_source_id) : null,
      discoveredAt: String(r.discovered_at),
    };
  }

  getItem(accountId: string, itemId: string): AcademicSubscriptionItem {
    const row = this.database.prepare("SELECT i.* FROM academic_subscription_items i JOIN academic_subscriptions s ON s.id = i.subscription_id AND s.account_id = i.account_id AND s.archived_at IS NULL WHERE i.id = ? AND i.account_id = ?").get(itemId, accountId) as Record<string, unknown> | undefined;
    if (!row) throw new Error("not_found");
    return this.itemFromRow(row);
  }

  triageItem(accountId: string, itemId: string, input: { status: SubscriptionTriageStatus; projectId?: string }): AcademicSubscriptionItem {
    return this.database.transaction(() => {
      if (!["unread", "project", "dismissed"].includes(input.status)) throw new Error("invalid_input");
      const item = this.getItem(accountId, itemId);
      let projectSourceId: string | null = item.triagedProjectSourceId;
      if (input.status === "project") {
        if (!input.projectId || !this.projects) throw new Error("invalid_input");
        if (!this.database.prepare("SELECT 1 FROM research_projects WHERE id = ? AND account_id = ? AND archived_at IS NULL AND status <> 'archived'").get(input.projectId, accountId)) throw new Error("not_found");
        const existing = projectSourceId && this.database.prepare("SELECT 1 FROM research_project_sources WHERE id = ? AND project_id = ? AND account_id = ? AND archived_at IS NULL").get(projectSourceId, input.projectId, accountId);
        if (!existing) {
        const actor = { id: accountId, loginName: accountId, email: "", displayName: "", role: "member" as const, state: "active" as const, authRevision: 1 };
        const added = this.projects.addFilelessSource(actor, input.projectId, {
          bibliography: {
            itemType: "document",
            title: item.title,
            authors: item.creators,
            ...(item.publishedDate ? { year: item.publishedDate } : {}),
            ...(item.container ? { containerTitle: item.container } : {}),
            ...(item.doi ? { doi: item.doi } : {}),
            ...(item.url ? { url: item.url } : {}),
          },
          note: `来自学术订阅 (${item.sourceLabel}): ${item.snippet.slice(0, 400)}`,
        });
        projectSourceId = added.id;
        }
      }
      const ts = this.now().toISOString();
      this.database.prepare("UPDATE academic_subscription_items SET triage_status = ?, triaged_project_source_id = ?, updated_at = ? WHERE id = ? AND account_id = ?")
        .run(input.status, projectSourceId, ts, itemId, accountId);
      return this.getItem(accountId, itemId);
    }).immediate();
  }
}
