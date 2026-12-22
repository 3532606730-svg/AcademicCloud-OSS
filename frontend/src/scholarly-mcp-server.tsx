import { useState } from "react";
import type { AcademicCloudApi } from "./api.ts";
import type { McpServerConfigRecord } from "./scholarly-v2-api.ts";

export function McpServerActions({ server, v2, zh, desktop, busy, remove, toggle }: {
  server:McpServerConfigRecord; v2:NonNullable<AcademicCloudApi["scholarlyV2"]>; zh:boolean; desktop:boolean; busy:boolean; remove:()=>void; toggle:()=>void;
}) {
  const t = (cn:string,en:string) => zh ? cn : en;
  const [tool,setTool] = useState(server.allowedTools[0] ?? "");
  const [args,setArgs] = useState("{}"), [output,setOutput] = useState(""), [running,setRunning] = useState(false);
  const old = server.lastStatus === "requires_reconfiguration";
  async function run(discover:boolean) {
    setOutput(""); setRunning(true);
    try {
      if (discover) {
        const {tools} = await v2.discoverMcpTools(server.id);
        setOutput(tools.length ? tools.map(x=>x.name).join("\n") : t("服务返回 0 项工具。","The service returned zero tools."));
      } else {
        let input:Record<string,unknown>;
        try { input = JSON.parse(args); } catch { throw new Error("invalid_arguments"); }
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid_arguments");
        const reply = await v2.callMcpTool(server.id,tool,input);
        setOutput(JSON.stringify(reply.result,null,2));
      }
    } catch (e) {
      const code = e && typeof e === "object" && "code" in e ? e.code : e instanceof Error ? e.message : "";
      if (code === "approval_required") setOutput(t("本次请求未获批准。","This request did not receive approval."));
      else if (code === "invalid_arguments" || code === "invalid_input") setOutput(t("请输入有效的 JSON 对象，参数最多 2048 字节。","Enter a valid JSON object of up to 2048 bytes."));
      else if (code === "mcp_server_disabled" || code === "mcp_tool_not_allowed" || code === "not_found") setOutput(t("当前配置不允许此操作。","The current configuration does not allow this action."));
      else setOutput(t("未收到有效结果，请核对服务地址及连接。","No valid result was received. Check the endpoint and connection."));
    }
    finally {setRunning(false);}
  }
  return <div className="studio-row" style={{display:"grid",gap:6}}>
    <strong>{server.name}</strong>
    {old ? <details><summary>{t("旧连接配置（未启用）","Earlier connection configuration (inactive)")}</summary>
      <p>{server.transport === "stdio" ? t("命令连接需要受信的本地启动配置。","Command connections require a trusted local launcher configuration.")
        : t("请重新保存服务地址与允许的工具。","Save the endpoint and allowed tools again.")}</p>
      <pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{[server.endpointOrCommand,...server.args].join("\n")}</pre>
    </details> : <span>{server.endpointOrCommand}{!server.enabled && t("（已停用）"," (disabled)")}</span>}
    {desktop && server.enabled && !old && <>
      <button type="button" disabled={busy || running} onClick={()=>void run(true)}>{t("查询可用工具","Discover tools")}</button>
      {server.allowedTools.length > 0 && <><label>{t("工具","Tool")}
        <select value={tool} onChange={e=>{setTool(e.target.value);setArgs("{}");setOutput("");}}>
          {server.allowedTools.map(name=><option key={name}>{name}</option>)}
        </select></label>
        <label>{t("发送的参数（JSON）","Arguments to send (JSON)")}<textarea value={args} maxLength={2048} onChange={e=>setArgs(e.target.value)}/></label>
        <button type="button" disabled={busy || running} onClick={()=>void run(false)}>{t("核对并调用","Review and call")}</button></>}
    </>}
    {output && <pre role="status" style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere",maxHeight:240,overflow:"auto"}}>{output}</pre>}
    {desktop && !old && <button type="button" className="button button--quiet" disabled={busy || running} onClick={toggle}>{server.enabled ? t("停用连接","Disable connection") : t("启用连接","Enable connection")}</button>}
    <button type="button" className="button button--quiet" disabled={busy || running} onClick={remove}>{t("移除","Remove")}</button>
  </div>;
}
