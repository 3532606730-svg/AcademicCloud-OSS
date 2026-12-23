import { preferenceSections } from "../../desktop/src/workstation-commands.mjs";
import type { CommandPaletteItem } from "./command-palette.tsx";
import { openDesktopPreferences } from "./desktop-preference-state.ts";
import type { WorkbenchMenuItem } from "./workbench-context-menu.tsx";
import type { Translator } from "./i18n-react.tsx";
import type { ThemeMode } from "./theme.tsx";
import type { WorkspaceView } from "./view-context.ts";

export type WorkspaceCommandActions = Record<string, CommandPaletteItem["onSelect"] | undefined>;

/** What the sidebar offers under 工具, in the words of the work rather than of the module. */
export function workspaceTools(actions: WorkspaceCommandActions, t: Translator, zh: boolean): WorkbenchMenuItem[] {
  const groups: [string, [string, string][]][] = zh ? [
    ["查资料", [["tool-databases", "学术数据库导航"], ["research-sources", "研究资源库"], ["research-subscriptions", "学术订阅"], ["studio-deep-research", "专题检索"]]],
    ["整理", [["catalog-batch", t("bulk.batchCatalog")], ["catalog-history", "编目记录与撤销"], ["nav-recent", "阅读记录与收藏集"], ["nav-favorites", t("nav.favorites")], ["nav-downloads", "已下载的文献"]]],
    ["研究", [["studio-glossary", "术语与语料"], ["studio-graph", "材料关联与引用"], ["studio-tei", "古籍录文与校订"], ["local-research", "纪年换算与文字对勘"], ["studio-integrity", "论证与引文自查"], ["desktop-docx-to-pdf", "Word 转 PDF"]]],
    ["记录", [["research-activity", "任务进度"], ["research-history", "研究变更与撤销"]]],
  ] : [
    ["Find", [["tool-databases", "Database directory"], ["research-sources", "Research sources"], ["research-subscriptions", "Subscriptions"], ["studio-deep-research", "Topic searches"]]],
    ["Organize", [["catalog-batch", t("bulk.batchCatalog")], ["catalog-history", "Cataloguing history"], ["nav-recent", "Reading records and collections"], ["nav-favorites", t("nav.favorites")], ["nav-downloads", "Downloaded literature"]]],
    ["Research", [["studio-glossary", "Glossary and corpus"], ["studio-graph", "Connections and citations"], ["studio-tei", "Transcription"], ["local-research", "Chronology and collation"], ["studio-integrity", "Arguments and integrity"], ["desktop-docx-to-pdf", "Word to PDF"]]],
    ["Records", [["research-activity", "Task progress"], ["research-history", "Research history and undo"]]],
  ];
  return groups.flatMap(([group, entries]) => entries.flatMap(([id, label]) => {
    const onSelect = actions[id];
    return onSelect ? [{ label, onSelect }] : [];
  }).map((item, index) => index === 0 ? { ...item, group } : item));
}

export function workspacePaletteItems(actions: WorkspaceCommandActions, t: Translator, zh: boolean,
  view: WorkspaceView | null, researchOpen: boolean, theme: ThemeMode, desktopPreferences: boolean): CommandPaletteItem[] {
  const groupWorkspace = zh ? "工作区导航" : "Workspace";
  const groupTools = zh ? "研究与 AI 助手" : "Research & AI";
  const groupDesktop = zh ? "本机" : "This computer";
  const groupTheme = zh ? "外观与主题" : "Appearance";
  const groupStudio = zh ? "研究工具" : "Research tools";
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
    { id: "nav-inbox", group: groupWorkspace, title: zh ? "待整理" : "To organize",
      subtitle: zh ? "整理待入库线索、导入文献并转为证据卡" : "Triage incoming leads and promote to evidence cards",
      keywords: ["inbox", "leads", "triage", "待整理", "研究收件箱", "收件箱", "线索"] },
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
    { id: "studio-deep-research", group: groupStudio, title: zh ? "专题检索" : "Topic searches",
      subtitle: zh ? "在后台查资料库和公开学术库，得到带出处的报告" : "Search your Library and public databases in the background and get a report",
      keywords: ["研究方法", "search", "reports", "skill", "mcp", "检索", "技能", "deep", "research", "深度研究", "专题研究任务"] },
    { id: "studio-glossary", group: groupStudio, title: zh ? "术语与语料" : "Glossary and corpus",
      subtitle: zh ? "统一术语的写法和译名，在自己的文字里查词" : "Keep terms consistent and look words up in your own texts",
      keywords: ["glossary", "corpus", "term", "术语", "语料"] },
    { id: "studio-graph", group: groupStudio, title: zh ? "材料关联与引用" : "Connections and citations",
      subtitle: zh ? "看材料之间的关联和引用最多的文献" : "See how material is connected and what is cited most",
      keywords: ["知识图谱", "graph", "backlink", "citation", "recommend", "图谱", "引文", "推荐"] },
    { id: "studio-tei", group: groupStudio, title: zh ? "古籍录文与校订" : "Transcriptions",
      subtitle: zh ? "录原文和句读稿，对勘两份录文，导入导出 TEI" : "Transcribe, punctuate and compare texts, import and export TEI",
      keywords: ["tei", "xml", "classical", "transcription", "古籍", "录文", "校订"] },
    { id: "studio-integrity", group: groupStudio, title: zh ? "论证与引文自查" : "Arguments and integrity",
      subtitle: zh ? "检查脚注、引文和论点的缺口，打包导出课题成果" : "Look for gaps in notes, quotations and claims, export the project",
      keywords: ["argument", "integrity", "bundle", "publish", "论证", "反证", "诚信", "成果包"] },
    { id: "studio-index", group: groupStudio, title: zh ? "搜索索引与浏览器采集" : "Search index and clipper",
      subtitle: zh ? "重新整理本机搜索索引，从浏览器收集文献" : "Maintain the local search index and collect literature from the browser",
      keywords: ["semantic", "vector", "clipper", "extension", "语义", "索引", "插件"] },
    { id: "tool-assistant-dock", group: groupTools, title: zh ? "打开 AI 助手" : "Open the AI assistant",
      subtitle: zh ? "就正在看的文献或稿件提问" : "Ask about the document or draft in front of you",
      keywords: ["ai", "agent", "assistant", "chat", "助手", "智能体"] },
    { id: "tool-assistant-expand", group: groupTools, title: zh ? "放大 AI 助手" : "Expand the AI assistant",
      subtitle: zh ? "占满窗口，适合看长对话和修改建议" : "Use the whole window for long conversations and proposals",
      keywords: ["ai", "expand", "assistant", "宽屏", "展开"] },
    { id: "tool-ai-settings", group: groupTools, title: zh ? "AI 与模型设置" : "AI and models",
      subtitle: zh ? "连接模型，选平时用哪一个" : "Connect models and choose the one you use",
      keywords: ["settings", "model", "deepseek", "api", "设置", "模型"] },
    { id: "desktop-docx-to-pdf", group: groupDesktop, title: zh ? "Word 转 PDF" : "Word to PDF",
      subtitle: zh ? "在本机转换，脚注留在原来的页" : "Convert on this computer with footnotes on their pages",
      keywords: ["docx", "word", "pdf", "convert", "local", "转换", "排版"] },
    { id: "nav-downloads", group: groupDesktop, title: zh ? "已下载的文献" : "Downloaded literature",
      subtitle: zh ? "断网也能读的文献，点书名打开" : "Documents that open without a connection",
      keywords: ["download", "cache", "offline", "下载", "缓存", "离线"] },
    { id: "desktop-offline", group: groupDesktop, title: zh ? "离线工作台" : "Offline workspace",
      subtitle: zh ? "断网时读已下载的文献，写页注和文稿" : "Read downloaded documents and write without a connection",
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
