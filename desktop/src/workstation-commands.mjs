export const preferenceSections = Object.freeze([
  ["account", "账户", "Account"],
  ["appearance", "外观", "Appearance"],
  ["ai", "AI 与模型", "AI & Models"],
  ["ocr", "OCR", "OCR"],
  ["compute", "本地计算", "Local Compute"],
  ["storage", "存储与同步", "Storage & Sync"],
  ["export", "文献与写作", "Literature & Writing"],
  ["shortcuts", "快捷键", "Shortcuts"],
  ["advanced", "高级", "Advanced"],
  ["about", "关于", "About"],
]);

export const workstationCommands = Object.freeze([
  "new-project", "new-draft", "cite-project-excerpt", "search-workspace", "catalog-batch", "catalog-history",
  "nav-library", "nav-research", "nav-writing", "nav-communication", "nav-inbox", "nav-favorites", "nav-pending", "nav-recycle",
  "tool-databases", "tool-assistant-dock", "tool-assistant-expand", "command-palette", "import-files",
  "studio-deep-research", "studio-glossary", "studio-graph", "studio-tei", "studio-integrity", "studio-index",
  "close-document", "find-in-document", "focus-reading", "toggle-details", "toggle-assistant", "reset-layout",
  "nav-recent", "bibliography", "theme-light", "theme-dark", "theme-system",
  "desktop-docx-to-pdf", "desktop-offline", "sync-status", "account-manage", "sign-out",
  "research-history", "research-sources", "research-subscriptions", "research-activity", "local-research",
]);

export const paletteShortcuts = Object.freeze(["Ctrl+K", "Ctrl+Shift+K", "Ctrl+Shift+P"]);

export function workstationCommandSelection(value) {
  if (!Array.isArray(value) || value.length > workstationCommands.length ||
    !value.every(id => workstationCommands.includes(id))) return null;
  return new Set(value);
}

export function preferenceSection(value) {
  return preferenceSections.some(([id]) => id === value) ? value : null;
}

export function preferencesUrl(origin, section) {
  const url = new URL("/workstation/", origin);
  url.searchParams.set("desktopWindow", "preferences");
  url.searchParams.set("section", section);
  return url.href;
}

export function isPreferencesPage(value, origin) {
  const url = URL.parse(value);
  return !!url && url.origin === origin && !url.username && !url.password && url.pathname === "/workstation/" &&
    url.searchParams.get("desktopWindow") === "preferences" &&
    preferenceSection(url.searchParams.get("section")) !== null;
}

export function workstationMenu(open, run, showWorkstation, paletteShortcut = paletteShortcuts[0], language = "zh-CN") {
  const t = (zh, en) => language === "en" ? en : zh;
  const separator = { type: "separator" };
  const command = (label, id) => ({ label, id, enabled: false, click: () => run(id) });
  const settings = (label, section) => ({ label, click: () => open(section) });
  const palette = command(t("命令面板…", "Command palette…"), "command-palette");
  // The workspace's IME-aware handler owns keyboard input. Show its binding in the menu.
  const paletteAccelerator = process.platform === "darwin" ? {} : { accelerator: paletteShortcut, registerAccelerator: false };
  return [
    { label: "AcademicCloud", submenu: [
      settings(t("偏好设置…", "Preferences…"), "appearance"), settings(t("账户…", "Account…"), "account"), command(t("退出登录", "Sign out"), "sign-out"),
      separator, { role: "quit", label: t("退出 AcademicCloud", "Quit AcademicCloud") },
    ] },
    { label: t("文件", "File"), submenu: [
      command(t("新建课题…", "New project…"), "new-project"), command(t("新建文稿…", "New manuscript…"), "new-draft"), separator,
      command(t("导入文献…", "Import documents…"), "import-files"), command(t("书目导入导出…", "Import or export bibliography…"), "bibliography"),
      separator, command(t("最近阅读", "Recently read"), "nav-recent"),
      command(t("关闭当前文档", "Close current document"), "close-document"),
    ] },
    { label: t("编辑", "Edit"), submenu: [
      { role: "undo", label: t("撤销", "Undo") }, { role: "redo", label: t("重做", "Redo") }, command(t("研究变更与撤销…", "Research history and undo…"), "research-history"), separator,
      { role: "cut", label: t("剪切", "Cut") }, { role: "copy", label: t("复制", "Copy") }, { role: "paste", label: t("粘贴", "Paste") },
      { role: "selectAll", label: t("全选", "Select all") }, separator, command(t("引用资料…", "Cite a source…"), "cite-project-excerpt"),
      separator, command(t("在文档中查找", "Find in document"), "find-in-document"),
      command(t("全局检索…", "Search workspace…"), "search-workspace"),
    ] },
    { label: t("视图", "View"), submenu: [
      command(t("资料库", "Library"), "nav-library"), command(t("我的研究", "My research"), "nav-research"), command(t("写作", "Writing"), "nav-writing"), command(t("学术交流", "Discussions"), "nav-communication"),
      command(t("显示或隐藏 AI 助手", "Toggle AI assistant"), "toggle-assistant"), command(t("专注阅读", "Focus reading"), "focus-reading"),
      command(t("显示或隐藏文献详情", "Toggle document details"), "toggle-details"), command(t("重置工作区布局", "Reset workspace layout"), "reset-layout"), separator,
      { label: t("主题", "Theme"), submenu: [command(t("浅色", "Light"), "theme-light"), command(t("深色", "Dark"), "theme-dark"), command(t("跟随系统", "System"), "theme-system")] },
      { role: "resetZoom", label: t("重置缩放", "Reset zoom") }, { role: "zoomIn", label: t("放大", "Zoom in") }, { role: "zoomOut", label: t("缩小", "Zoom out") },
      { role: "togglefullscreen", label: t("全屏", "Full screen") },
    ] },
    { label: t("研究", "Research"), submenu: [
      command(t("学术数据库…", "Academic databases…"), "tool-databases"),
      command(t("研究资源库…", "Research sources…"), "research-sources"), command(t("学术订阅…", "Subscriptions…"), "research-subscriptions"),
      separator,
      command(t("专题检索与技能…", "Saved searches and skills…"), "studio-deep-research"),
      command(t("术语与语料…", "Glossary and corpus…"), "studio-glossary"),
      command(t("引文与知识图谱…", "Citation and knowledge graphs…"), "studio-graph"),
      command(t("古籍整理与 TEI XML…", "Classical texts and TEI XML…"), "studio-tei"),
      command(t("纪年换算与文字对勘…", "Chronology and text comparison…"), "local-research"),
      command(t("论证审查与成果导出…", "Review arguments and export…"), "studio-integrity"),
    ] },
    { label: t("工具", "Tools"), submenu: [
      { ...palette, ...paletteAccelerator }, command(t("任务进度…", "Task progress…"), "research-activity"), separator,
      command(t("研究收件箱", "Research inbox"), "nav-inbox"), command(t("批量编目…", "Batch cataloguing…"), "catalog-batch"), command(t("编目记录与撤销…", "Cataloguing history and undo…"), "catalog-history"),
      command(t("回收站", "Recycle bin"), "nav-recycle"), command(t("Word 转 PDF…", "Word to PDF…"), "desktop-docx-to-pdf"),
      separator, command(t("离线文献", "Offline documents"), "desktop-offline"), command(t("同步状态", "Sync status"), "sync-status"),
    ] },
    { label: t("窗口", "Window"), submenu: [
      { label: t("显示工作台", "Show workspace"), click: showWorkstation }, { role: "minimize", label: t("最小化", "Minimize") }, { role: "close", label: t("关闭窗口", "Close window") },
    ] },
    { label: t("帮助", "Help"), submenu: [
      settings(t("快捷键…", "Shortcuts…"), "shortcuts"), settings(t("关于与开源许可…", "About and open source licenses…"), "about"),
    ] },
  ];
}
