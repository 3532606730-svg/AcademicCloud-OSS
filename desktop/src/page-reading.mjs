// One rule for the text of a page, used by single page reads and by the search index alike.
import { pageWindowLimit, pageWindowText } from "./search-page-samples.mjs";
import { ocrContract } from "./windows-ocr.mjs";

const { hasMachinePageText } = await ocrContract();

// A handful of characters, or a layer decoded with the wrong font table, says nothing about the page.
function unreadable(layer) {
  const compact = layer.replace(/\s+/gu, "");
  if ([...compact].length < 10) return true;
  const letters = compact.match(/\p{L}/gu) ?? [];
  return letters.filter(letter => letter >= "\u0080" && letter <= "ÿ").length > .3 * letters.length;
}

/**
 * What the assistant reads on a page: the researcher's own correction, else the text layer of the PDF, else what was
 * recognised on this computer. Recognised regions that supplement a text layer follow it. Null while the page has no text.
 */
export function pageReading(native, saved) {
  const layer = native?.text?.trim() ? native.text : "";
  const corrected = typeof saved?.correctedText === "string";
  const own = corrected ? saved.correctedText : hasMachinePageText(saved?.text ?? "") ? saved.text : "";
  const supplement = !!layer && !!saved?.analysis?.supplementalRegions;
  const layerReading = { kind: "native", text: layer, truncated: !!native?.truncated };
  const { kind, text, truncated } = supplement ? own.trim() ? { kind: "recognized", text: layer + "\n" + own, truncated: !!native.truncated } : layerReading
    : corrected ? { kind: "corrected", text: own, truncated: false }
    : own && unreadable(layer) ? { kind: "recognized", text: own, truncated: saved.truncated === true } : layerReading;
  return text.trim() ? { kind, text: pageWindowText(text), truncated: truncated || text.length > pageWindowLimit } : null;
}
