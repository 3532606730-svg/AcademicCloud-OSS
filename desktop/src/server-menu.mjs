import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { forgetCurrent, selectWorkspace, serverEntry, testServer } from "./server-workspaces.mjs";

const pickerPage = new URL("./server-picker.html", import.meta.url).href;
const label = value => value.replaceAll("&","&&");

export function serverMenu(store, parent, queue, refresh) {
  let picker;
  const open = () => {
    if (picker) { picker.focus(); return; }
    const owner = parent();
    const win = picker = new BrowserWindow({ width:480,height:545,minWidth:415,minHeight:505,
      ...(owner && {parent:owner,modal:true}), webPreferences:{
        preload:fileURLToPath(new URL("./server-picker.cjs",import.meta.url)),
        partition:"server-picker",sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,
      } });
    win.removeMenu();
    win.webContents.setWindowOpenHandler(() => ({action:"deny"}));
    win.webContents.on("will-navigate", event => event.preventDefault());
    win.once("closed", () => { picker = null; });
    void win.loadURL(pickerPage).catch(() => { if (!win.isDestroyed()) win.close(); });
  };
  const handle = (name, action) => ipcMain.handle("servers:" + name, (event, input) => {
    if (!picker || picker.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame?.url !== pickerPage) return null;
    return action(input);
  });
  handle("list", () => store.current.servers);
  handle("test", origin => testServer(origin).catch(() => false));
  handle("import", async () => {
    const result = await dialog.showOpenDialog(picker,{properties:["openFile"],filters:[{name:"AcademicCloud",extensions:["json"]}]});
    if (result.canceled) return null;
    const file = result.filePaths[0];
    const info = await stat(file);
    if (!info.isFile() || info.size > 8192) throw new Error("Invalid configuration");
    return serverEntry(JSON.parse((await readFile(file,"utf8")).replace(/^\uFEFF/u,"")));
  });
  handle("choose", input => {
    const next = selectWorkspace(store.current,input);
    if (next.active === store.current.active) {
      store.current = store.save(next);
      refresh();
      picker.close();
      return true;
    }
    return queue(next);
  });
  function menu() {
    const state = store.current;
    const current = state.servers.find(row => row.origin === state.active);
    const confirm = remove => {
      const answer = dialog.showMessageBoxSync(parent(), {type:"question",
        message:remove ? "退出账号并移除此数据库配置？" : "退出当前数据库账号？",
        detail:current.origin + "\n本机研究资料会保留。离线退出时仅注销本机登录。", defaultId:0,cancelId:0,
        buttons:["取消",remove ? "退出并移除" : "退出登录"]});
      if (answer === 1) queue(remove ? forgetCurrent(state) : state, true);
    };
    return {label:label(current.name.slice(0,24)) + " ▾", submenu:[
      ...state.servers.map(row => ({label:label(row.name + "   " + row.origin), type:"normal",
        enabled:row.origin !== state.active,
        click:() => queue({...state, active:row.origin})})),
      {type:"separator"},{label:"添加或管理数据库…",click:open},
      {label:"退出当前账号",click:() => confirm(false)},
      {label:"移除当前数据库…",click:() => confirm(true)},
    ]};
  }
  return {open,menu};
}

export function restartWorkspace(store, next) {
  try {
    store.save(next);
    // Don't replay a reader deep link or the installer first-run flag in a different workspace.
    const args = app.isPackaged ? [] : [app.getAppPath()];
    // Preserve a custom data root without forwarding a URL or any unrelated flags.
    if (app.commandLine.hasSwitch("user-data-dir")) args.push("--user-data-dir=" + app.getPath("userData"));
    app.relaunch({args});
  } catch {
    dialog.showErrorBox("AcademicCloud","切换失败。请检查本机存储权限和可用空间，重新打开工作站。");
  }
}
