const {contextBridge,ipcRenderer} = require("electron");
if (process.isMainFrame) contextBridge.exposeInMainWorld("servers", {
  list: () => ipcRenderer.invoke("servers:list"),
  choose: input => ipcRenderer.invoke("servers:choose",input),
  test: origin => ipcRenderer.invoke("servers:test",origin),
  importFile: () => ipcRenderer.invoke("servers:import"),
});
