import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SealedJsonStore } from "./sealed-store.mjs";

const integer = (x, lo, hi) => Number.isSafeInteger(x) && x >= lo && x <= hi;
const dollars = new Intl.NumberFormat("en-US", {style:"currency", currency:"USD", maximumFractionDigits:6, useGrouping:false});
const usd = value => dollars.format(value / 1_000_000);
const active = (grant, now) => !!grant && (grant.expiresAt === null || Date.parse(grant.expiresAt) > now);

// The SQLite ledger is updated in place, while every approval edit replaces
// the sealed file atomically. A restored copy must not recreate spending rights.
const identity = file => file?.isFile() && file.ino>0n && file.nlink===1n
  ? [file.dev,file.ino,file.birthtimeNs].join(":") : null;
async function fileId(path) {
  try { return identity(await lstat(path,{bigint:true})); }
  catch (error) { if (error.code==="ENOENT") return null; throw error; }
}

export class DeviceModelBudgets {
  constructor(databasePath, storage, now = Date.now) {
    this.now = now;
    this.databasePath = databasePath;
    this.store = new SealedJsonStore(join(dirname(databasePath), "model-approvals.v1"), storage, 128 * 1024, () => ({ grants: [] }),
      data => Array.isArray(data?.grants) && data.grants.length <= 100);
  }

  async #bound(state,ledger) {
    return !!ledger && state.ledger===ledger && !!state.approval && state.approval===await fileId(this.store.path);
  }

  async current(accountId, origin, registry, includeInactiveLimits = false) {
    const state = await this.store.read();
    if (!state.grants.length || !await this.#bound(state,await fileId(this.databasePath))) return [];
    const grants = state.grants.filter(g => g.accountId === accountId && g.accountOrigin === origin && active(g, this.now()));
    if (!registry) return grants;
    return grants.flatMap(grant => {
      const model = registry.models.find(row => row.id === grant.profileId);
      const provider = model && registry.providers.find(row => row.id === model.providerId);
      const usable = model?.devicePricing && model.remoteModelId === grant.modelId && provider?.baseUrl === grant.baseUrl
        && (grant.unlimited || (grant.inputMicrosPerMillion >= model.devicePricing.inputMicrosPerMillion && grant.outputMicrosPerMillion >= model.devicePricing.outputMicrosPerMillion))
        && provider.credentialRevision === (grant.credentialRevision ?? (grant.maxCostMicros === 0 ? 0 : 1));
      if (usable) return [grant];
      return includeInactiveLimits && model && provider && !grant.unlimited ? [{...grant,needsReauthorization:true}] : [];
    });
  }

  async update({ accountId, origin, input, registry, confirm, current }) {
    if (!input || typeof input !== "object" || !Array.isArray(registry.models) || !Array.isArray(registry.providers)) throw new Error("budget_invalid");
    const model = registry.models.find(m => m.id === input.profileId);
    const provider = registry.providers.find(p => p.id === model?.providerId);
    const action = input.action;
    if (!model || !provider || !["approve","authorize","revoke"].includes(action) || !await current()) throw new Error("budget_invalid");
    const ledger = await fileId(this.databasePath);
    if (!ledger) throw new Error("budget_not_saved");
    let grant;
    const sameProfile = g => g.accountId === accountId && g.accountOrigin === origin && g.profileId === model.id;
    const hasLimit = grants => grants.some(g => sameProfile(g) && active(g,this.now()) && g.unlimited !== true);
    if (action === "authorize") {
      const pricing = model.devicePricing;
      if (Array.isArray(input) || Object.keys(input).length !== 2 || !Object.hasOwn(input,"action") || !Object.hasOwn(input,"profileId")
        || provider.execution !== "cloud" || provider.credentialStatus !== "configured" || !model.effectiveEnabled
        || !integer(provider.credentialRevision,1,Number.MAX_SAFE_INTEGER)
        // Consent without a limit does not depend on a known price. The dialog says that the provider may charge.
        || !integer(pricing?.inputMicrosPerMillion,0,Number.MAX_SAFE_INTEGER)
        || !integer(pricing?.outputMicrosPerMillion,0,Number.MAX_SAFE_INTEGER)) throw new Error("budget_invalid");
      // A changed price or key can hide a limit from the filtered registry view.
      if (hasLimit(await this.current(accountId,origin))) throw new Error("budget_limit_exists");
      if ((await this.current(accountId,origin,registry)).some(g => sameProfile(g) && g.unlimited === true)) return {changed:false};
      grant = {id:randomUUID(), accountOrigin:origin, accountId, profileId:model.id, baseUrl:provider.baseUrl,
        modelId:model.remoteModelId, credentialRevision:provider.credentialRevision, unlimited:true, expiresAt:null,
        inputMicrosPerMillion:pricing.inputMicrosPerMillion, outputMicrosPerMillion:pricing.outputMicrosPerMillion};
      const zh = [`模型 ${grant.modelId} · ${grant.baseUrl}`,
        "允许本机当前账户将任务选定的研究材料发送给此云模型。服务商可能收费，本机不设用量或费用上限。可随时撤销。"].join("\n");
      const en = [`Model ${grant.modelId} · ${grant.baseUrl}`,
        "Allow this account on this device to send selected research materials to this cloud model. The provider may charge you. There is no local usage or spending limit. You can revoke approval at any time."].join("\n");
      if (!await confirm(zh,en)) return {changed:false};
    } else if (action === "approve") {
      const pricing = model.devicePricing;
      const local = provider.execution === "member_device";
      if (!pricing || !integer(provider.credentialRevision,0,Number.MAX_SAFE_INTEGER)
        || !integer(pricing.inputMicrosPerMillion,local ? 0 : 1,Number.MAX_SAFE_INTEGER)
        || !integer(pricing.outputMicrosPerMillion,local ? 0 : 1,Number.MAX_SAFE_INTEGER)
        || !integer(input.maxCalls,1,10_000)
        || !integer(input.maxInputTokens,1,1_000_000_000) || !integer(input.maxOutputTokens,input.maxCalls * 64,100_000_000)
        || (local ? input.maxCostMicros!==0 : !integer(input.maxCostMicros,1,1_000_000_000))
        || (input.hours !== null && !integer(input.hours,1,24))) throw new Error("budget_invalid");
      grant = { id: randomUUID(), accountOrigin:origin, accountId, profileId:model.id, modelId:model.remoteModelId, baseUrl:provider.baseUrl,
        credentialRevision:provider.credentialRevision, maxCalls:input.maxCalls, maxInputTokens:input.maxInputTokens, maxOutputTokens:input.maxOutputTokens, maxCostMicros:input.maxCostMicros,
        inputMicrosPerMillion:pricing.inputMicrosPerMillion, outputMicrosPerMillion:pricing.outputMicrosPerMillion, expiresAt:input.hours === null ? null : new Date(this.now()+input.hours*3600_000).toISOString() };
      if (grant.expiresAt === null) {
        const existing = (await this.current(accountId, origin, registry)).find(saved => saved.profileId === model.id);
        if (existing && Object.entries(grant).every(([key,value]) => key === "id" || existing[key] === value)) return {changed:false};
      }
      const zh = [`模型 ${grant.modelId} · ${grant.baseUrl}`, `范围为本机当前账户，最多 ${grant.maxCalls} 次模型请求。`,
        `输入共 ${grant.maxInputTokens.toLocaleString("zh-CN")} Token，输出共 ${grant.maxOutputTokens.toLocaleString("zh-CN")} Token。`,
        local ? "本机回环服务，无密钥，服务预算为 0 USD。" : `按每百万输入 ${usd(pricing.inputMicrosPerMillion)}、输出 ${usd(pricing.outputMicrosPerMillion)} 核算费用上界，总额上限 ${usd(grant.maxCostMicros)} USD。`,
        grant.expiresAt === null ? "此总额用完即停，不自动续费，可随时撤回。" : `授权截至 ${new Date(grant.expiresAt).toLocaleString("zh-CN")}。`,
        "模型可接收本轮选择的研究材料。确认后替换此模型先前的本机预算。"].join("\n");
      const en = [
        `Model ${grant.modelId} · ${grant.baseUrl}`,
        `Up to ${grant.maxCalls} requests for the current account on this device.`,
        `Total limits of ${grant.maxInputTokens.toLocaleString("en-US")} input tokens and ${grant.maxOutputTokens.toLocaleString("en-US")} output tokens.`,
        local ? "Local loopback service without an API key. Service budget is 0 USD."
          : `Estimated at up to ${usd(pricing.inputMicrosPerMillion)} per million input tokens and ${usd(pricing.outputMicrosPerMillion)} per million output tokens. Total limit ${usd(grant.maxCostMicros)} USD.`,
        grant.expiresAt === null ? "Usage stops at the limit. No automatic renewal. You can revoke approval at any time."
          : `Approval expires on ${new Date(grant.expiresAt).toLocaleString("en-US")}.`,
        "The model may receive research materials selected for this task. Approval replaces the previous budget for this model on this device."
      ].join("\n");
      if (!await confirm(zh, en)) return {changed:false};
    }
    if (!await current()) throw new Error("budget_authority_changed");
    const changed = await this.store.update(async state => {
      if (!await current()) return false;
      if (!await this.#bound(state,ledger)) state.grants = [];
      if (action === "authorize" && hasLimit(state.grants)) return false;
      state.grants = state.grants.filter(g => active(g,this.now()) && !sameProfile(g));
      if (grant) state.grants.push(grant);
      return state.grants.length <= 100;
    }, async () => await current() && ledger===await fileId(this.databasePath), (state,file) => {
      state.ledger = ledger;
      state.approval = identity(file);
      if (!state.approval) throw new Error("budget_not_saved");
    });
    if (!changed) throw new Error("budget_not_saved");
    return {changed:true};
  }
}
