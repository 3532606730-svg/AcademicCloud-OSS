/// <reference path="../types/citeproc.d.ts" />
import CSL from "citeproc";

import type { CitationLocator, CitationResult, CitationStyleId, NormalizedCslItem } from "./citation.js";
import { CitationError } from "./citation.js";
import { citationStyleDescriptor, citationStyleXml } from "./styles.js";

const MINIMAL_LOCALE = `<?xml version="1.0" encoding="utf-8"?>
<locale xmlns="http://purl.org/net/xbiblio/csl" xml:lang="en-US">
  <style-options punctuation-in-quote="false"/>
  <dates><date form="text"><date-part name="year"/></date><date form="numeric"><date-part name="year"/></date></dates>
  <terms><term name="and">and</term><term name="et-al">et al.</term><term name="no date">n.d.</term><term name="page">page</term><term name="page" form="short">p.</term><term name="volume">volume</term><term name="issue">issue</term><term name="open-quote">“</term><term name="close-quote">”</term><term name="open-inner-quote">‘</term><term name="close-inner-quote">’</term></terms>
</locale>`;

type LocatorLabels = Readonly<Record<CitationLocator["type"], (locator: CitationLocator) => string>>;

/** Print a label once. People and models often type it together with the number, such as 卷一 or p. 45. */
const labelled = (before: string, written: RegExp, after = "") => (locator: CitationLocator) =>
  written.test(locator.value) ? locator.value : `${before}${folio(locator)}${after}`;
const custom = ({ value, label }: CitationLocator, separator = "") =>
  !label || value.startsWith(label) ? value : `${label}${separator || (/[\w.]$/u.test(label) && /^[\w.]/u.test(value) ? " " : "")}${value}`;

const CHICAGO_LOCATORS: LocatorLabels = {
  page: labelled("p. ", /^(?:pp?\.|pages?\s)/iu),
  page_range: labelled("pp. ", /^(?:pp?\.|pages?\s)/iu),
  volume: labelled("vol. ", /^vol(?:s?\.|umes?\s)/iu),
  fascicle: labelled("fasc. ", /^fasc(?:\.|icles?\s)/iu),
  chapter: labelled("chap. ", /^ch(?:ap)?(?:s?\.|ters?\s)/iu),
  juan: labelled("juan ", /^juan\s|卷/iu),
  folio: labelled("fol. ", /^fol(?:s?\.|ios?\s)/iu),
  line: labelled("line ", /^lines?\s/iu),
  item: labelled("item ", /^items?\s/iu),
  document_number: labelled("doc. no. ", /^doc(?:\.|ument\s)/iu),
  archive_call_number: labelled("archive call no. ", /^archive\s/iu),
  custom: (locator) => custom(locator, " "),
};

const CHINESE_LOCATORS: LocatorLabels = {
  page: labelled("第", /[页頁叶葉]/u, "页"),
  page_range: labelled("第", /[页頁叶葉]/u, "页"),
  volume: labelled("第", /卷/u, "卷"),
  fascicle: labelled("第", /[册冊]/u, "册"),
  chapter: labelled("第", /章/u, "章"),
  juan: labelled("卷", /卷/u),
  folio: labelled("第", /[叶葉页頁]/u, "叶"),
  line: labelled("第", /行/u, "行"),
  item: labelled("第", /[条條]/u, "条"),
  document_number: labelled("文书号", /[号號]/u),
  archive_call_number: labelled("档号", /[档檔]/u),
  custom: (locator) => custom(locator),
};

function folio(locator: CitationLocator): string {
  if (!locator.side || /[abrv]$/iu.test(locator.value)) return locator.value;
  return `${locator.value}${locator.side === "recto" ? "a" : "b"}`;
}

/** The processor reads a leading "vol." as its own label and drops it. The mark keeps it and is removed from the finished text. */
const KEEP_LABEL = "\u2060";
function locatorText(style: CitationStyleId, locators: CitationLocator[], item: NormalizedCslItem): string {
  const english = style === "chicago-notes-bibliography" || (["article-journal", "chapter", "paper-conference"].includes(item.type)
    && style !== "gb-t-7714-2025" && /^en(?:-|$)/iu.test(item.language ?? ""));
  const labels = english ? CHICAGO_LOCATORS : CHINESE_LOCATORS;
  const parts = locators.map((locator) => labels[locator.type](locator));
  if (!english) return parts.join("，");
  if (style === "chicago-notes-bibliography") for (const [index, locator] of locators.entries()) {
    // A page in a numbered volume is written 2:45.
    const next = locators[index + 1];
    if (locator.type === "volume" && /^\d+$/u.test(locator.value) && (next?.type === "page" || next?.type === "page_range") && /^\d/u.test(next.value))
      parts.splice(index, 2, `${locator.value}:${next.value}`, "");
  }
  return parts.filter(Boolean).map((part) => part.startsWith("vol") ? KEEP_LABEL + part : part).join(", ");
}

function clean(value: string): string {
  return value
    .replace(/<[^>]+>/gu, "")
    .replaceAll(KEEP_LABEL, "")
    .replace(/&nbsp;|\u00a0/gu, " ")
    .replace(/&amp;/gu, "&")
    .replace(/\s+/gu, " ")
    .replace(/\s+([,.;:，。；：])/gu, "$1")
    .trim();
}

function citationText(updates: ArrayLike<readonly [number, string, string]>, citationId: string): string {
  const matching = Array.from(updates).find((update) => update[2] === citationId) ?? Array.from(updates).at(-1);
  if (!matching?.[1]) throw new CitationError("formatting_failed");
  return clean(matching[1]);
}

export function renderCitation(
  style: CitationStyleId,
  item: NormalizedCslItem,
  locators: CitationLocator[],
): Pick<CitationResult, "style" | "outputs"> {
  try {
    const system = {
      retrieveItem: (id: string) => id === item.id ? item : {},
      retrieveLocale: () => MINIMAL_LOCALE,
    };
    const engine = new CSL.Engine(system, citationStyleXml(style), style === "chicago-notes-bibliography" ? "en-US" : "zh-CN", true);
    engine.setOutputFormat("text");
    engine.updateItems([item.id]);
    const locator = locatorText(style, locators, item);
    const fullId = "academiccloud-full";
    const citationItem = { id: item.id, ...(locator ? { locator, label: "page" } : {}) };
    const first = engine.processCitationCluster(
      { citationID: fullId, citationItems: [citationItem], properties: { noteIndex: 1 } },
      [],
      [],
    );
    const full = citationText(first[1], fullId);
    const descriptor = citationStyleDescriptor(style, CSL.PROCESSOR_VERSION);
    let short: string | null = null;
    if (descriptor.supportsShortNote) {
      const shortId = "academiccloud-short";
      const second = engine.processCitationCluster(
        { citationID: shortId, citationItems: [citationItem], properties: { noteIndex: 2 } },
        [[fullId, 1]],
        [],
      );
      short = citationText(second[1], shortId);
    }
    const bibliography = engine.makeBibliography();
    if (!bibliography || !bibliography[1][0]) throw new CitationError("formatting_failed");
    return {
      style: descriptor,
      outputs: {
        citation: full,
        fullNote: descriptor.supportsShortNote ? full : null,
        shortNote: short,
        bibliography: clean(bibliography[1][0]),
      },
    };
  } catch (error: unknown) {
    if (error instanceof CitationError) throw error;
    throw new CitationError("formatting_failed", { cause: error });
  }
}
