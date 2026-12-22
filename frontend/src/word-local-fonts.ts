import { fontFace } from "@academiccloud/compute-contracts/manuscript-page-layout";

export const aliases: Record<string, string> = { SimSun: "宋体", FangSong: "仿宋", KaiTi: "楷体", SimHei: "黑体" };

// Keep the device inventory in the renderer, outside assistant context and saved proposals.
export async function localFontFamilies(): Promise<string[]> {
  const browser = window as Window & { queryLocalFonts?: () => Promise<{ family: string }[]> };
  const list = await browser.queryLocalFonts?.();
  const families = [...new Set((list ?? []).map(f => f.family).filter(f => fontFace(f) === f))].sort();
  if (!families.length) throw new Error("Local fonts unavailable");
  return families;
}

function familyKey(name: string) {
  const normalized = name.normalize("NFC").toLowerCase();
  return Object.entries(aliases).find(([, label]) => label === normalized)?.[0].toLowerCase() ?? normalized;
}

export function unlistedFonts(requested: readonly string[], local: readonly string[]) {
  const installed = new Set(local.map(familyKey));
  return requested.filter(name => !installed.has(familyKey(name)));
}
