import { preferenceSections } from "../../desktop/src/workstation-commands.mjs";
import type { CommandPaletteItem } from "./command-palette.tsx";
import { openDesktopPreferences } from "./desktop-preference-state.ts";
import type { Translator } from "./i18n-react.tsx";
import type { ThemeMode } from "./theme.tsx";
import type { WorkspaceView } from "./view-context.ts";

export type WorkspaceCommandActions = Record<string, CommandPaletteItem["onSelect"] | undefined>;

export function workspacePaletteItems(actions: WorkspaceCommandActions, t: Translator, zh: boolean,
  view: WorkspaceView | null, researchOpen: boolean, theme: ThemeMode, desktopPreferences: boolean): CommandPaletteItem[] {
  const groupWorkspace = zh ? "工作区导航" : "Workspace";
  const groupTools = zh ? "研究与 AI 助手" : "Research & AI";
  const groupDesktop = zh ? "桌面本地算力" : "Desktop Compute";
  const groupTheme = zh ? "外观与主题" : "Appearance";
  const groupStudio = zh ? "学术工作室" : "Scholarly Studio";
  const descriptions = [
    { id: "new-project", group: groupWorkspace, title: zh ? "新建课题" : "New project", keywords: ["create study", "创建课题"] },
    { id: "new-draft", group: groupWorkspace, title: zh ? "新建文稿" : "New draft", keywords: ["new manuscript", "创建稿件"] },
    { id: "cite-project-excerpt", group: zh ? "写作" : "Writing", title: zh ? "引用资料" : "Cite sources",
      keywords: ["引用课题摘录", "Cite project excerpt", "citation", "footnote", "evidence", "资料库", "脚注", "引文", "证据卡"] },
    { id: "nav-library", group: groupWorkspace, title: t("nav.library"),
      subtitle: zh ? "浏览共享文献资料库、目录与编目详情" : "Browse shared library catalogue and holdings",
      keywords: ["library", "books", "files", "文献", "资料", "网盘"] },
    { id: "search-workspace", group: groupTools, title: zh ? "全局检索" : "Search workspace",
      keywords: ["search", "full text", "全文", "检索", "搜索", "异体字"] },
    { id: "nav-communication", group: groupWorkspace, title: zh ? "学术交流" : "Discussions",
      keywords: ["chat", "messages", "学术交流", "私聊", "群聊", "消息"] },
    { id: "nav-writing", group: groupWorkspace, title: t("nav.writing"),
      subtitle: zh ? "进入长文稿件、证据卡与 A4 排版写作" : "Manuscript workbench, evidence cards, and A4 export",
      keywords: ["writing", "manuscript", "paper", "thesis", "写作", "论文", "稿件"] },
    { id: "nav-research", group: groupWorkspace, title: zh ? "我的研究" : "My Research",
      subtitle: zh ? "打开课题、相关文献、研究笔记与文稿" : "Open projects, sources, research notes and manuscripts",
      keywords: ["research", "reader", "pdf", "notes", "collections", "阅读", "标注", "专题"] },
    { id: "nav-inbox", group: groupWorkspace, title: zh ? "研究收件箱" : "Research Inbox",
      subtitle: zh ? "整理待入库线索、导入文献并转为证据卡" : "Triage incoming leads and promote to evidence cards",
      keywords: ["inbox", "leads", "triage", "收件箱", "线索"] },
    { id: "catalog-batch", group: groupTools, title: t("bulk.batchCatalog"), keywords: ["catalogue", "batch", "编目", "未编目", "批量"] },
    { id: "catalog-history", group: groupTools, title: zh ? "编目记录与撤销" : "Cataloguing history",
      keywords: ["catalogue", "catalog", "batch", "history", "撤销", "编目", "历史", "批次"] },
    { id: "research-history", group: groupTools, title: zh ? "研究变更与撤销" : "Research history and undo", keywords: ["历史", "恢复", "undo"] },
    { id: "research-activity", group: groupTools, title: zh ? "任务进度" : "Task progress", keywords: ["任务中心", "正在进行", "tasks"] },
    { id: "research-subscriptions", group: groupTools, title: zh ? "学术订阅" : "Subscriptions", keywords: ["期刊", "跟踪", "RSS", "Atom"] },
    { id: "local-research", group: groupTools, title: zh ? "纪年换算与文字对勘" : "Chronology and collation", keywords: ["年号", "干支", "历法", "对比", "公开文献检索", "Public sources"] },
    { id: "nav-favorites", group: groupWorkspace, title: t("nav.favorites"),
      subtitle: zh ? "查看星标文献" : "View starred sources",
      keywords: ["favorites", "starred", "收藏", "星标"] },
    { id: "nav-pending", group: groupWorkspace, title: t("nav.pending"),
      subtitle: zh ? "查看待处理上传与整理项" : "Inspect pending uploads and items",
      keywords: ["pending", "uploads", "待处理"] },
    { id: "nav-recycle", group: groupWorkspace, title: t("nav.recycle"),
      subtitle: zh ? "恢复或清理回收站项目" : "Restore or empty deleted items",
      keywords: ["recycle", "trash", "bin", "回收站"] },
    { id: "research-sources", group: groupTools, title: zh ? "研究资源库" : "Research sources",
      keywords: ["external sources", "外部来源", "学术来源"] },
    { id: "tool-databases", group: groupTools, title: zh ? "学术数据库导航" : "Database Directory",
      subtitle: zh ? "快速检索外部史料与学术数据库入口" : "Browse curated academic database portals",
      keywords: ["database", "directory", "archive", "数据库", "史料"] },
    { id: "studio-deep-research", group: groupStudio, title: zh ? "专题检索与技能" : "Saved searches and skills",
      subtitle: zh ? "检索报告、技能与 MCP 工具" : "Search reports, skills & MCP tools",
      keywords: ["search", "reports", "skill", "mcp", "检索", "技能", "deep", "research", "深度研究", "专题研究任务"] },
    { id: "studio-glossary", group: groupStudio, title: zh ? "个人学术术语库与语料库" : "Personal Glossary & Academic Corpus",
      subtitle: zh ? "简繁异体折叠术语库与多语平行语料检索" : "Variant-aware glossary and parallel multilingual corpus",
      keywords: ["glossary", "corpus", "term", "术语", "语料"] },
    { id: "studio-graph", group: groupStudio, title: zh ? "双向链接、知识图谱与引文网络" : "Knowledge Graph, Citation Network & Recommendations",
      subtitle: zh ? "跨实体知识图谱、学术史引文脉络与语义推荐" : "Bi-directional links, citation historiography & recommendations",
      keywords: ["graph", "backlink", "citation", "recommend", "图谱", "引文", "推荐"] },
    { id: "studio-tei", group: groupStudio, title: zh ? "古籍录文、标点校订与 TEI XML" : "Classical Transcription & TEI P5 XML",
      subtitle: zh ? "直排古籍录文、句读校勘记与 TEI P5 导出导入" : "Classical transcription, apparatus criticus & TEI XML",
      keywords: ["tei", "xml", "classical", "transcription", "古籍", "录文", "校订"] },
    { id: "studio-integrity", group: groupStudio, title: zh ? "论证矩阵、学术诚信核查与成果包" : "Arguments, Integrity Audit & Research Bundle",
      subtitle: zh ? "论点反证辨析、引文诚信自查与完整 ZIP 成果包" : "Argument counter-evidence matrix, integrity check & ZIP bundle",
      keywords: ["argument", "integrity", "bundle", "publish", "论证", "反证", "诚信", "成果包"] },
    { id: "studio-index", group: groupStudio, title: zh ? "本地检索索引与浏览器采集插件" : "Local Search Index & Browser Clipper",
      subtitle: zh ? "重建本地检索索引与配置 Edge/Chrome 文献采集插件" : "Rebuild the local search index and set up browser clipper",
      keywords: ["semantic", "vector", "clipper", "extension", "语义", "索引", "插件"] },
    { id: "tool-assistant-dock", group: groupTools, title: zh ? "打开 AI 学术助手（侧栏停靠）" : "Open AI Research Assistant (Dock)",
      subtitle: zh ? "结合当前文献或稿件发起问答与检索" : "Ask grounded questions or run tools in docked sidebar",
      keywords: ["ai", "agent", "assistant", "chat", "助手", "智能体"] },
    { id: "tool-assistant-expand", group: groupTools, title: zh ? "展开 AI 助手工作区" : "Expand AI assistant workspace",
      subtitle: zh ? "在宽屏视图中审阅长对话与修改建议" : "Review long synthesis and proposals in expanded panel",
      keywords: ["ai", "expand", "assistant", "宽屏", "展开"] },
    { id: "tool-ai-settings", group: groupTools, title: zh ? "AI 模型与连接设置" : "AI Model & Provider Settings",
      subtitle: zh ? "管理 DeepSeek 等模型连接与角色配置" : "Configure external model providers and roles",
      keywords: ["settings", "model", "deepseek", "api", "设置", "模型"] },
    { id: "desktop-docx-to-pdf", group: groupDesktop, title: zh ? "本地 Word (.docx) 转换 PDF" : "Convert Local Word (.docx) to PDF",
      subtitle: zh ? "在本机转换 PDF，保留页下注" : "Convert to PDF locally with footnotes on their pages.",
      keywords: ["docx", "word", "pdf", "convert", "local", "转换", "排版"] },
    { id: "desktop-offline", group: groupDesktop, title: zh ? "离线阅读与本地缓存" : "Offline Reading & Local Cache",
      subtitle: zh ? "查看离线缓存文献与待同步标注" : "Inspect cached documents and pending annotations",
      keywords: ["offline", "cache", "sync", "离线", "缓存"] },
    { id: "theme-light", group: groupTheme, title: zh ? "切换到浅色主题" : "Switch to Light Theme",
      subtitle: zh ? "明亮清透的日间纸感界面" : "Bright paper-inspired daytime appearance",
      keywords: ["light", "day", "theme", "appearance", "浅色", "日间", "主题"] },
    { id: "theme-dark", group: groupTheme, title: zh ? "切换到深色主题" : "Switch to Dark Theme",
      subtitle: zh ? "低眩光深蓝夜间学术界面" : "Low-glare deep slate nighttime appearance",
      keywords: ["dark", "night", "theme", "appearance", "深色", "暗黑", "夜间", "主题"] },
    { id: "theme-system", group: groupTheme, title: zh ? "主题跟随系统" : "Use System Theme",
      subtitle: zh ? "自动匹配操作系统深浅色模式" : "Match operating system light/dark setting",
      keywords: ["system", "auto", "theme", "系统", "自动", "主题"] },
  ];
  const items: CommandPaletteItem[] = [];
  for (const entry of descriptions) {
    const onSelect = actions[entry.id];
    if (!onSelect) continue;
    const active = entry.id === "nav-" + view || entry.id === "theme-" + theme;
    const badge = active ? (zh ? "当前" : "Active") : entry.id === "nav-research" && researchOpen ? (zh ? "已打开" : "Open") : undefined;
    items.push({ ...entry, onSelect, badge });
  }
  if (desktopPreferences) {
    for (const [section, cn, en] of preferenceSections) {
      if (section === "ai" && actions["tool-ai-settings"]) continue;
      items.push({ id: "preferences-" + section, group: zh ? "偏好设置" : "Preferences", title: zh ? cn : en,
        keywords: [cn, en, "preferences", "设置"], onSelect: () => openDesktopPreferences(section) });
    }
  }
  return items;
}
