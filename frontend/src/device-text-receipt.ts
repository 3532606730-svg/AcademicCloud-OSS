import { DEVICE_PAGE_OCR_TEXT_BYTES } from "../../backend/src/research-agent/contracts.ts";
import type { DeviceTextReceipt } from "../../backend/src/research-agent/session-service.ts";
import type { DesktopPageOcr } from "./desktop-host.ts";

export function deviceTextLabel(zh: boolean, revision?: number) {
  return revision ? (zh ? `我的校订 · 第 ${revision} 版` : `My correction · revision ${revision}`)
    : (zh ? "本机 OCR · 机器识别" : "On-device OCR · machine transcription");
}

/** Use the same Unicode-safe byte boundary for sending and for the member's later inspection. */
export function devicePageExcerpt(page: Extract<DesktopPageOcr, {state:"ready"}>, correctionRevision?: number) {
  const selected = correctionRevision === undefined ? page.text :
    page.revision === correctionRevision ? page.correctedText : undefined;
  if (typeof selected !== "string") return null;
  const bytes = new Uint8Array(DEVICE_PAGE_OCR_TEXT_BYTES);
  const { read, written } = new TextEncoder().encodeInto(selected, bytes);
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(0, written));
  return { text, truncated: (correctionRevision === undefined && page.truncated) || read < selected.length };
}

export async function matchDeviceText(page: DesktopPageOcr, physicalPage: number, proof: DeviceTextReceipt) {
  if (page.state !== "ready" || page.physicalPage !== physicalPage) return null;
  const excerpt = devicePageExcerpt(page, proof.correctionRevision);
  if (!excerpt || excerpt.truncated !== proof.truncated || excerpt.text.length !== proof.textUnits) return null;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(excerpt.text));
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return hex === proof.contentSha256 ? excerpt.text : null;
}
