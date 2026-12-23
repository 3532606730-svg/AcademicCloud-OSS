const { contextBridge, ipcRenderer } = require("electron");

function subscribe(channel, onChange) {
  const listener = (_, value) => onChange(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld("__AC_DESKTOP__", {
    platform: process.platform,
    ...(process.argv.includes("--academiccloud-preferences") ? { deviceSettings: {
      accountAction: input => ipcRenderer.invoke("device:cloud-account", input),
      budget: input => ipcRenderer.invoke("device:budget", input),
      request: request => ipcRenderer.invoke("device:request", request),
      session: () => ipcRenderer.invoke("device:session"),
    } } : {}),
    workstation: process.argv.includes("--academiccloud-preferences") ? {
      kind: "preferences",
      currentSection: () => ipcRenderer.invoke("desktop:preferences-current"),
      subscribeSection: callback => subscribe("desktop:preferences-section", callback),
      subscribeDownload: callback => subscribe("desktop:download-state", callback),
      subscribeSession: callback => subscribe("desktop:session-changed", callback),
      run: id => ipcRenderer.invoke("desktop:run-command", id),
      openPage: target => ipcRenderer.invoke("desktop:open-page", target),
      openSystemSettings: target => ipcRenderer.invoke("desktop:open-system-settings",target),
      info: () => ipcRenderer.invoke("desktop:info"),
      checkUpdate: () => ipcRenderer.invoke("desktop:check-update"),
      installUpdate: version => ipcRenderer.invoke("desktop:install-update", version),
      downloadUpdate: () => ipcRenderer.invoke("desktop:download-update"),
      diagnostics: () => ipcRenderer.invoke("desktop:diagnostics"),
      zoom: factor => ipcRenderer.invoke("desktop:zoom", factor),
    } : {
      kind: "workspace",
      firstRun: process.argv.includes("--academiccloud-first-run"),
      setTheme: mode => ipcRenderer.send("desktop:theme", mode),
      ...(process.platform === "win32" ? { menu: (x, y) => ipcRenderer.invoke("desktop:window-menu", x, y) } : {}),
      setAvailableCommands: (ids, paletteShortcut, language) => ipcRenderer.send("desktop:available-commands", ids, paletteShortcut, language),
      open: section => ipcRenderer.invoke("desktop:open-preferences", section),
      subscribeFontCheck: check => {
        const listener = async (event, names) => {
          const port = event.ports[0];
          if (!port) return;
          try { port.postMessage(await check(names)); }
          catch { port.postMessage(null); }
          finally { port.close(); }
        };
        ipcRenderer.on("desktop:word-fonts",listener);
        return () => ipcRenderer.removeListener("desktop:word-fonts",listener);
      },
      subscribeCommand: callback => subscribe("desktop:command", callback),
      subscribeDownload: callback => subscribe("desktop:download-state", callback),
    },
    readerLink: {
      pending: () => ipcRenderer.invoke("reader-link:pending"),
      seen: (id) => ipcRenderer.send("reader-link:seen", id),
      subscribe: (onAvailable) => {
        const notify = () => onAvailable();
        ipcRenderer.on("reader-link:available", notify);
        return () => ipcRenderer.removeListener("reader-link:available", notify);
      },
    },
    saveManuscriptPdf: input => ipcRenderer.invoke("manuscript:save-pdf", input),
    previewManuscriptPdf: (id, input) => ipcRenderer.invoke("manuscript:preview-pdf", id, input),
    releaseManuscriptProof: id => ipcRenderer.invoke("manuscript:release-proof", id),
    saveManuscriptProof: id => ipcRenderer.invoke("manuscript:save-proof", id),
    checkReviewCopy: input => ipcRenderer.invoke("manuscript:check-review-copy", input),
    saveManuscriptDocx: input => ipcRenderer.invoke("manuscript:save-docx", input),
    saveResearchTable: input => ipcRenderer.invoke("manuscript:save-table", input),
    convertDocxToPdf: () => ipcRenderer.invoke("manuscript:convert-docx-pdf"),
    ...(process.argv.includes("--academiccloud-preferences") ? {} : {
      bibliographyFolder: {
        run: input => ipcRenderer.invoke("bibliography:folder",input),
        subscribe: callback => subscribe("bibliography:folder-changed",()=>callback()),
      },
      saveProjectBibliography: input => ipcRenderer.invoke("project:save-bibliography", input),
      localCore: {
        accountAction: input => ipcRenderer.invoke("device:cloud-account", input),
        request: (request, searchId) => searchId === undefined ? ipcRenderer.invoke("device:request", request) : ipcRenderer.invoke("device:request", request, searchId),
        cancelSearch: id => ipcRenderer.invoke("device:cancel-search", id),
        session: () => ipcRenderer.invoke("device:session"),
        sync: () => ipcRenderer.invoke("device:sync"),
        syncStatus: () => ipcRenderer.invoke("device:sync-status"),
        resolveConflict: details => ipcRenderer.invoke("device:resolve-conflict", details),
      },
      localResearch: {
        capabilities: () => ipcRenderer.invoke("local-research:capabilities"),
        execute: (requestId, request) => ipcRenderer.invoke("local-research:execute", requestId, request),
        cancel: requestId => ipcRenderer.invoke("local-research:cancel", requestId),
      },
      publicCatalog: {
        search: (id, input) => ipcRenderer.invoke("catalog:search", id, input),
        cancel: id => ipcRenderer.invoke("catalog:cancel", id),
      },
    }),
    manuscripts: {
      beginShared: target => ipcRenderer.invoke("manuscript:begin-shared", target),
      checkSharedSession: (handle, permission) => ipcRenderer.invoke("manuscript:check-shared-session", handle, permission),
      saveShared: (handle, draft) => ipcRenderer.invoke("manuscript:save-shared", handle, draft),
      releaseShared: handle => ipcRenderer.invoke("manuscript:release-shared", handle),
      cache: id => ipcRenderer.invoke("manuscript:cache", id),
      list: () => ipcRenderer.invoke("manuscript:list"),
      open: id => ipcRenderer.invoke("manuscript:open", id),
      save: (id, revision, draft) => ipcRenderer.invoke("manuscript:save-local", id, revision, draft),
      compare: id => ipcRenderer.invoke("manuscript:compare", id),
      keepBoth: (id, title) => ipcRenderer.invoke("manuscript:keep-both", id, title),
      sync: () => ipcRenderer.invoke("manuscript:sync"),
    },
    originals: {
      prepare: (source, store = false, title) => ipcRenderer.invoke("original:prepare", source, store, title),
      read: (handle, begin, end) => ipcRenderer.invoke("original:read", handle, begin, end),
      release: handle => ipcRenderer.invoke("original:release", handle),
      summary: () => ipcRenderer.invoke("original:summary"),
      checkIntegrity: () => ipcRenderer.invoke("original:check-integrity"),
      renew: key => ipcRenderer.invoke("original:renew", key),
      remove: key => ipcRenderer.invoke("original:remove", key),
      clear: () => ipcRenderer.invoke("original:clear"),
    },
    compute: {
      backgroundOcr: process.platform === "win32",
      capabilities: (force = false) => ipcRenderer.invoke("compute:capabilities", Boolean(force)),
      ocrCapabilities: (force = false) => ipcRenderer.invoke("compute:capabilities", Boolean(force), "ocr"),
      coverage: () => ipcRenderer.invoke("compute:coverage"),
      onTextReady: callback => subscribe("compute:text-ready", callback),
      extract: key => ipcRenderer.invoke("compute:extract", key),
      ocr: (key, language) => ipcRenderer.invoke("compute:ocr", key, language),
      recognizeReaderBook: (handle, language) => ipcRenderer.invoke("compute:recognize-reader-book", handle, language),
      readerBookCoverage: handle => ipcRenderer.invoke("compute:reader-book-coverage", handle),
      cancelReaderBook: handle => ipcRenderer.invoke("compute:cancel-reader-book", handle),
      recognizeReaderPage: (handle, page, language, region) => ipcRenderer.invoke("compute:recognize-reader-page", handle, page, language, region),
      correctPageOcr: (handle,page,revision,text,region) => ipcRenderer.invoke("compute:correct-page-ocr",handle,page,revision,text,region),
      readPageOcr: (handle, page, region) => ipcRenderer.invoke("compute:read-page-ocr", handle, page, region),
      readBookOcr: handle => ipcRenderer.invoke("compute:read-book-ocr", handle),
      retentionPages: key => ipcRenderer.invoke("compute:retention-pages", key),
      retainOcr: (key, requestId) => ipcRenderer.invoke("compute:retain-ocr", key, requestId),
      agentOcrReport: preferred => ipcRenderer.invoke("compute:agent-ocr-report", preferred),
      runApprovedOcr: async (proposalId, onProgress) => {
        const unsubscribe = typeof onProgress === "function" && subscribe("compute:approved-ocr-progress", update => {
          if (update.proposalId === proposalId) onProgress({ saved: update.saved, total: update.total });
        });
        try { return await ipcRenderer.invoke("compute:approved-ocr", proposalId); }
        finally { if (unsubscribe) unsubscribe(); }
      },
      cachedOcr: (action, language) => ipcRenderer.invoke("compute:cached-ocr", action, language),
      cancelOcr: jobId => ipcRenderer.invoke("compute:cancel-ocr", jobId),
      search: (query, limit) => ipcRenderer.invoke("compute:search", query, limit),
      rebuildSearch: () => ipcRenderer.invoke("compute:rebuild-search"),
      jobs: () => ipcRenderer.invoke("compute:jobs"),
    },
    offline: {
      list: () => ipcRenderer.invoke("offline:list"),
      open: key => ipcRenderer.invoke("offline:open", key),
      citation: (handle,request) => ipcRenderer.invoke("offline:citation",handle,request),
      retry: reading => ipcRenderer.invoke("offline:retry", reading),
      show: () => ipcRenderer.invoke("offline:show"),
      notes: handle => ipcRenderer.invoke("offline:notes", handle),
      saveNote: (handle, value) => ipcRenderer.invoke("offline:save-note", handle, value),
      syncNotes: keepBothId => ipcRenderer.invoke("offline:sync-notes", keepBothId),
      syncSummary: () => ipcRenderer.invoke("offline:sync-summary"),
      highlights: handle => ipcRenderer.invoke("offline:highlights", handle),
      addHighlight: (handle, draft) => ipcRenderer.invoke("offline:add-highlight", handle, draft),
      removeHighlight: (handle, id) => ipcRenderer.invoke("offline:remove-highlight", handle, id),
      syncHighlights: keepRemoteId => ipcRenderer.invoke("offline:sync-highlights", keepRemoteId),
      highlightSummary: () => ipcRenderer.invoke("offline:highlight-summary"),
      evidence: handle => ipcRenderer.invoke("offline:evidence", handle),
      saveEvidence: (handle, draft) => ipcRenderer.invoke("offline:save-evidence", handle, draft),
      syncEvidence: () => ipcRenderer.invoke("offline:sync-evidence"),
      evidenceSummary: () => ipcRenderer.invoke("offline:evidence-summary"),
    },
  });
}
