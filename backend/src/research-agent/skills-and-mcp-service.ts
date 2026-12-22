import { randomUUID } from "node:crypto";
import { mcpEndpoint, sendMcpAction, type DeviceMcpAuthority, type McpAction } from "./mcp-transport.js";
import type { SqliteDatabase } from "../persistence/sqlite/database.js";
import type { SourceEgressPort, SourceHttpsClient } from "../research-sources/ports.js";

export type SkillCategory =
  | "general" | "literature_review" | "collation" | "citation_audit"
  | "cataloging" | "transcription" | "argument_analysis" | "translation";

export interface ResearchSkillRecord {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly category: SkillCategory;
  readonly systemGuidance: string;
  readonly recommendedTools: readonly string[];
  readonly outputTemplate: string;
  readonly enabled: boolean;
  readonly builtin: boolean;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface McpServerConfigRecord {
  readonly id: string;
  readonly name: string;
  readonly transport: "stdio" | "http";
  readonly endpointOrCommand: string;
  readonly args: readonly string[];
  readonly allowedTools: readonly string[];
  readonly approvalPolicy: "always_ask" | "read_auto_write_ask";
  readonly enabled: boolean;
  readonly lastStatus: string;
  readonly lastCheckedAt: string | null;
  readonly updatedAt: string;
}

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const CATEGORIES = new Set<SkillCategory>([
  "general", "literature_review", "collation", "citation_audit",
  "cataloging", "transcription", "argument_analysis", "translation",
]);

export const BUILTIN_RESEARCH_SKILLS: readonly ResearchSkillRecord[] = Object.freeze([
  {
    id: "builtin_historiography", slug: "historiography-review", title: "学术史梳理与跨库检索",
    description: "联合检索专业学术数据库与个人馆藏，按年代脉络与学派争鸣梳理研究史。",
    category: "literature_review",
    systemGuidance: "先检索个人馆藏与专业学术数据库，生成中/英/日等多语种关键词；严格区分第一部分（专业库与馆藏实检结果）与第二部分（补充综合），按时间梳理代表性著作与范式转向。",
    recommendedTools: ["federated_academic_search", "global_hybrid_search", "build_citation_network", "recommend_literature"],
    outputTemplate: "## 第一部分：学术数据库与馆藏检索结果\n## 第二部分：学术史脉络与核心争鸣",
    enabled: true, builtin: true, revision: 1, updatedAt: "2026-12-06T00:00:00.000Z",
  },
  {
    id: "builtin_collation", slug: "ancient-text-collation", title: "古籍版本对勘与录文校订",
    description: "确定性比对多版本异文，生成校勘记与 TEI P5 XML 录文记录。",
    category: "collation",
    systemGuidance: "先核查馆藏来源和版本，再读取各版本对应的物理页，逐字校勘或对齐平行文本。只记录原文可核实的异文。需要存档时保存录文。",
    recommendedTools: ["read_library_provenance", "read_indexed_pages", "collate_textual_witnesses", "save_classical_transcription"],
    outputTemplate: "### 底本与参校本\n### 异文校勘表\n### 校订结论",
    enabled: true, builtin: true, revision: 2, updatedAt: "2026-12-18T00:00:00.000Z",
  },
  {
    id: "builtin_citation_audit", slug: "citation-integrity-audit", title: "论文引文与学术诚信深度审计",
    description: "核查文稿全部脚注、引文出处、原件绑定、反证回应与书目完整性。",
    category: "citation_audit",
    systemGuidance: "通读文稿，核查引文和学术诚信问题，逐项核实每条脚注是否指向真实有效馆藏及页码，列出缺失出处与未回应反证。",
    recommendedTools: ["read_manuscript_content", "audit_manuscript_citations", "run_academic_integrity_check", "detect_evidence_impact"],
    outputTemplate: "### 诚信核查总览\n### 高优先级问题清单\n### 修订建议",
    enabled: true, builtin: true, revision: 2, updatedAt: "2026-12-18T00:00:00.000Z",
  },
  {
    id: "builtin_argument_critic", slug: "argument-counter-check", title: "论证与反证辩驳分析",
    description: "拆解核心论点与分论点，主动在馆藏与数据库中检索反证并检验论证边界。",
    category: "argument_analysis",
    systemGuidance: "读取项目论证矩阵与证据卡，主动以反方假设在馆藏和学术库中检索相反史料，更新论点与反证关联并提出边界限定建议。",
    recommendedTools: ["list_argument_claims", "global_hybrid_search", "federated_academic_search", "save_argument_claim"],
    outputTemplate: "### 核心论点与支撑证据\n### 潜在反证与史料张力\n### 论证修正建议",
    enabled: true, builtin: true, revision: 1, updatedAt: "2026-12-06T00:00:00.000Z",
  },
  {
    id: "builtin_translation", slug: "multilingual-philological-translation", title: "多语种考据级独立翻译",
    description: "结合个人术语库进行忠实学术翻译，标注疑难词句且不覆盖原文与 OCR。",
    category: "translation",
    systemGuidance: "先查个人术语库，保持译名一致。保留原文专名，在译注中标明存疑处。新译文单独保存。校订已有译文时，先读取原记录和修订号，再提交修订供研究者确认。",
    recommendedTools: ["list_glossary_terms", "read_indexed_pages", "read_document_translations", "save_document_translation", "revise_document_translation"],
    outputTemplate: "### 原文与译文对照\n### 术语与存疑说明",
    enabled: true, builtin: true, revision: 3, updatedAt: "2026-12-18T00:00:00.000Z",
  },
  {
    id: "builtin_catalog", slug: "catalog-metadata-extract", title: "馆藏自动编目与查重",
    description: "识别未编目 PDF 版权页与题名页，核对文件指纹后生成规范书目修订提议。",
    category: "cataloging",
    systemGuidance: "先找出馆藏中未编目的 PDF，检查文本覆盖率。核对文件指纹后读取版权页，拟定书目修订方案，提交学者确认。",
    recommendedTools: ["discover_uncatalogued_library_pdfs", "inspect_document_text_coverage", "lookup_duplicate_files", "propose_catalogue_patch"],
    outputTemplate: "### 查重与文本覆盖情况\n### 拟修订书目字段",
    enabled: true, builtin: true, revision: 2, updatedAt: "2026-12-18T00:00:00.000Z",
  },
]);

const toolNamePattern = /^[A-Za-z0-9_.-]{1,96}$/u;
function permittedTools(names: unknown): names is string[] {
  return Array.isArray(names) && names.length <= 100 && names.every(name => typeof name === "string" && toolNamePattern.test(name));
}

function safeJson<T>(raw: string, fallback: T): T {
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

export class SkillsAndMcpService {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly device?: { authority: DeviceMcpAuthority; egress: SourceEgressPort; client: SourceHttpsClient },
  ) {}

  // --- Reusable Research Skills ---
  private mapSkill(r: Record<string, unknown>): ResearchSkillRecord {
    return {
      id: String(r.id), slug: String(r.slug), title: String(r.title), description: String(r.description),
      category: String(r.category) as SkillCategory, systemGuidance: String(r.system_guidance),
      recommendedTools: safeJson<string[]>(String(r.recommended_tools_json), []),
      outputTemplate: String(r.output_template), enabled: Number(r.enabled) === 1,
      builtin: false, revision: Number(r.revision), updatedAt: String(r.updated_at),
    };
  }

  listSkills(accountId: string, options: { onlyEnabled?: boolean; category?: SkillCategory } = {}): ResearchSkillRecord[] {
    const custom = this.database.prepare<[string], Record<string, unknown>>(
      "SELECT * FROM research_skills WHERE account_id = ? AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 100",
    ).all(accountId).map((r) => this.mapSkill(r));
    const customSlugs = new Set(custom.map((s) => s.slug));
    const merged = [...custom, ...BUILTIN_RESEARCH_SKILLS.filter((b) => !customSlugs.has(b.slug))];
    return merged.filter((s) => (!options.onlyEnabled || s.enabled) && (!options.category || s.category === options.category));
  }

  createSkill(accountId: string, input: {
    slug: string; title: string; description?: string; category?: SkillCategory;
    systemGuidance: string; recommendedTools?: string[]; outputTemplate?: string; enabled?: boolean;
  }): ResearchSkillRecord {
    const slug = input.slug?.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 120);
    const title = input.title?.trim(), guidance = input.systemGuidance?.trim();
    const category = input.category ?? "general";
    if (!slug || !title || !guidance || !CATEGORIES.has(category)) throw new Error("invalid_input");
    const id = `sk_${randomUUID().replaceAll("-", "")}`;
    const now = new Date().toISOString();
    this.database.prepare(`
      INSERT INTO research_skills (id, account_id, slug, title, description, category, system_guidance, recommended_tools_json, output_template, enabled, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(account_id, slug) DO UPDATE SET title = excluded.title, description = excluded.description, category = excluded.category,
        system_guidance = excluded.system_guidance, recommended_tools_json = excluded.recommended_tools_json,
        output_template = excluded.output_template, enabled = excluded.enabled, archived_at = NULL, revision = research_skills.revision + 1, updated_at = excluded.updated_at
    `).run(id, accountId, slug, title.slice(0, 200), (input.description ?? "").trim().slice(0, 2000), category,
      guidance.slice(0, 16000), JSON.stringify((input.recommendedTools ?? []).slice(0, 40)),
      (input.outputTemplate ?? "").slice(0, 8000), input.enabled === false ? 0 : 1, now, now);
    const row = this.database.prepare<[string, string], Record<string, unknown>>(
      "SELECT * FROM research_skills WHERE account_id = ? AND slug = ?",
    ).get(accountId, slug)!;
    return this.mapSkill(row);
  }

  archiveSkill(accountId: string, id: string): void {
    const now = new Date().toISOString();
    const res = this.database.prepare(
      "UPDATE research_skills SET archived_at = ?, updated_at = ? WHERE id = ? AND account_id = ? AND archived_at IS NULL",
    ).run(now, now, id, accountId);
    if (res.changes === 0) throw new Error("not_found");
  }

  resolveSkillPrompt(accountId: string, slugOrId: string): { skill: ResearchSkillRecord; promptSection: string } {
    const skill = this.listSkills(accountId).find((s) => s.slug === slugOrId || s.id === slugOrId);
    if (!skill) throw new Error("not_found");
    return {
      skill,
      promptSection: `[Active Research Skill: ${skill.title} (${skill.slug})]\n${skill.systemGuidance}${skill.outputTemplate ? `\nSuggested structure:\n${skill.outputTemplate}` : ""}`,
    };
  }

  // Account configuration survives upgrades, including entries which now need manual reconfiguration.
  private mapMcp(r: Record<string, unknown>): McpServerConfigRecord {
    const target = String(r.endpoint_or_command), args = safeJson<unknown>(String(r.args_json), null);
    const tools = safeJson<unknown>(String(r.allowed_tools_json), null);
    let safe = r.transport === "http" && r.approval_policy === "always_ask" && Array.isArray(args) && !args.length && permittedTools(tools);
    try { mcpEndpoint(target); } catch { safe = false; }
    return {
      id: String(r.id), name: String(r.name), transport: String(r.transport) as "stdio" | "http",
      endpointOrCommand: target, args: Array.isArray(args) ? args.filter((arg): arg is string => typeof arg === "string") : [],
      allowedTools: permittedTools(tools) ? tools : [],
      approvalPolicy: String(r.approval_policy) as "always_ask" | "read_auto_write_ask",
      enabled: safe && Number(r.enabled) === 1, lastStatus: safe ? String(r.last_status) : "requires_reconfiguration",
      lastCheckedAt: r.last_checked_at ? String(r.last_checked_at) : null, updatedAt: String(r.updated_at),
    };
  }

  listMcpServers(accountId: string): McpServerConfigRecord[] {
    return this.database.prepare<[string], Record<string, unknown>>(
      "SELECT * FROM mcp_server_configs WHERE account_id = ? ORDER BY updated_at DESC LIMIT 50",
    ).all(accountId).map((r) => this.mapMcp(r));
  }

  upsertMcpServer(accountId: string, input: {
    name: string; transport: "stdio" | "http"; endpointOrCommand: string;
    args?: string[]; allowedTools?: string[]; approvalPolicy?: "always_ask" | "read_auto_write_ask"; enabled?: boolean;
  }): McpServerConfigRecord {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const target = typeof input.endpointOrCommand === "string" ? input.endpointOrCommand.trim() : "";
    if (!name || name.length > 120 || !target || target.length > 1024) throw new Error("invalid_input");
    if (input.transport !== "http" || (input.args !== undefined && (!Array.isArray(input.args) || input.args.length))
      || (input.approvalPolicy !== undefined && input.approvalPolicy !== "always_ask") || !permittedTools(input.allowedTools ?? [])
      || (input.enabled !== undefined && typeof input.enabled !== "boolean") || /[\u0000-\u001f\u007f]/u.test(name)) throw new Error("invalid_input");
    if (mcpEndpoint(target).protocol === "http:" && !this.device) throw new Error("mcp_requires_desktop");
    const id = `mcp_${randomUUID().replaceAll("-", "")}`;
    const now = new Date().toISOString();
    this.database.prepare(`
      INSERT INTO mcp_server_configs (id, account_id, name, transport, endpoint_or_command, args_json, allowed_tools_json, approval_policy, enabled, last_status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'configured', ?, ?)
      ON CONFLICT(account_id, name) DO UPDATE SET transport = excluded.transport, endpoint_or_command = excluded.endpoint_or_command,
        args_json = excluded.args_json, allowed_tools_json = excluded.allowed_tools_json, approval_policy = excluded.approval_policy,
        enabled = excluded.enabled, last_status = excluded.last_status, last_checked_at = NULL, updated_at = excluded.updated_at
    `).run(id, accountId, name, input.transport, target, "[]",
      JSON.stringify([...new Set(input.allowedTools ?? [])]), "always_ask", input.enabled ? 1 : 0, now, now);
    return this.mapMcp(this.database.prepare<[string, string], Record<string, unknown>>(
      "SELECT * FROM mcp_server_configs WHERE account_id = ? AND name = ?",
    ).get(accountId, name)!);
  }

  deleteMcpServer(accountId: string, id: string): void {
    const res = this.database.prepare("DELETE FROM mcp_server_configs WHERE id = ? AND account_id = ?").run(id, accountId);
    if (res.changes === 0) throw new Error("not_found");
  }

  private server(accountId:string, serverId:string): McpServerConfigRecord {
    const row = this.database.prepare<[string,string], Record<string,unknown>>("SELECT * FROM mcp_server_configs WHERE id = ? AND account_id = ?").get(serverId,accountId);
    if (!row) throw new Error("not_found");
    return this.mapMcp(row);
  }

  private async dispatch(accountId:string, server:McpServerConfigRecord, method:McpAction["method"], tool:string, args:Record<string,unknown>) {
    if (!server.enabled) throw new Error("mcp_server_disabled");
    if (!this.device) throw new Error("mcp_requires_desktop");
    if (method === "tools/call" && (typeof tool !== "string" || !toolNamePattern.test(tool) || !server.allowedTools.includes(tool))) throw new Error("mcp_tool_not_allowed");
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("invalid_input");
    const argumentsJson = JSON.stringify(args);
    // The native confirmation displays the complete payload to be transmitted.
    if (Buffer.byteLength(argumentsJson) > 2048) throw new Error("invalid_input");
    const action: McpAction = {serverId:server.id,name:server.name,endpoint:server.endpointOrCommand,method,tool,argumentsJson};
    const {authority, egress, client} = this.device;
    const current = async () => await authority.current(accountId) && JSON.stringify(this.server(accountId,server.id)) === JSON.stringify(server);
    if (!await authority.approve(accountId,action) || !await current()) throw new Error("approval_required");
    try {
      const result = await sendMcpAction(accountId,action,egress,client,current);
      if (!await current()) throw new Error("approval_required");
      return result;
    } catch (error) {
      if (error instanceof Error && ["approval_required","mcp_response_invalid","not_found"].includes(error.message)) throw error;
      throw new Error("mcp_connection_failed");
    }
  }

  async discoverMcpTools(accountId: string, serverId: string): Promise<{ server: McpServerConfigRecord; tools: McpToolDescriptor[] }> {
    const server = this.server(accountId,serverId);
    const now = new Date().toISOString();
    try {
      const res = (await this.dispatch(accountId, server, "tools/list", "", {})) as { tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }> };
      if (!res || !Array.isArray(res.tools) || res.tools.some(t => !t || typeof t.name !== "string" || !toolNamePattern.test(t.name))) throw new Error("mcp_response_invalid");
      const tools: McpToolDescriptor[] = res.tools.slice(0, 100).map((t) => ({
        name: String(t.name), description: String(t.description ?? ""), inputSchema: t.inputSchema ?? { type: "object" },
      }));
      this.database.prepare("UPDATE mcp_server_configs SET last_status = ?, last_checked_at = ?, updated_at = ? WHERE id = ? AND account_id = ? AND updated_at = ? AND enabled = 1")
        .run(`ok:${tools.length}_tools`, now, now, serverId, accountId, server.updatedAt);
      return { server: { ...server, lastStatus: `ok:${tools.length}_tools`, lastCheckedAt: now }, tools };
    } catch (e) {
      if (!(e instanceof Error) || !["mcp_response_invalid", "mcp_connection_failed"].includes(e.message)) throw e;
      const status = "error:" + e.message;
      this.database.prepare("UPDATE mcp_server_configs SET last_status = ?, last_checked_at = ?, updated_at = ? WHERE id = ? AND account_id = ? AND updated_at = ? AND enabled = 1")
        .run(status, now, now, serverId, accountId, server.updatedAt);
      throw e;
    }
  }

  async callMcpTool(accountId: string, serverId: string, toolName: string, args: Record<string, unknown>): Promise<{ serverId: string; toolName: string; result: unknown }> {
    const server = this.server(accountId,serverId);
    const result = await this.dispatch(accountId,server,"tools/call",toolName,args);
    return { serverId, toolName, result };
  }
}
