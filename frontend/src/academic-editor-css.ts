import { fontFace } from "@academiccloud/compute-contracts/manuscript-page-layout";
import {
  type AcademicStyleRole, type ManuscriptPageSettings, academicStyleRoles, defaultAcademicAlignment, resolveAcademicStyle,
} from "@academiccloud/compute-contracts/manuscript-types";

/** The style element is a direct child of its own page. Implicit @scope keeps
 * adjacent manuscripts independent, including during tab transitions. */
export function academicEditorCss(settings: ManuscriptPageSettings): string {
  const selectors: Record<AcademicStyleRole, string> = {
    body: ".ProseMirror > p:not([data-ms-role])", heading1: ".ProseMirror > h1",
    heading2: ".ProseMirror > h2", heading3: ".ProseMirror > h3", quote: ".ProseMirror > blockquote",
    abstract: '.ProseMirror > p[data-ms-role="abstract"]', bibliography: '.ProseMirror > p[data-ms-role="bibliography"]',
    title: '.ProseMirror > p[data-ms-role="title"], .tt-a4-page > .tt-page-header, .ms-a4-paper > .ms-paper-title, .ms-block[data-ms-role="title"] .ms-block-input',
    caption: '.ProseMirror > p[data-ms-role="caption"], .ms-figure figcaption, .ms-block[data-ms-role="caption"] .ms-block-input',
    table: ".ProseMirror table",
    footnote: '.tt-note-row[data-note-kind="footnote"]', endnote: '.tt-note-row[data-note-kind="endnote"]',
  };
  const rules = academicStyleRoles.map(role => {
    const resolved = resolveAcademicStyle(settings, role);
    const family = [fontFace(resolved.latinFontFamily), fontFace(resolved.fontFamily)].filter(Boolean);
    const {before, after} = resolved.paragraphSpacing;
    const styles = [
      "font-family:" + family.map(face => '"' + face + '"').concat("serif").join(","),
      "font-size:" + resolved.fontSizePt + "pt",
      "line-height:" + resolved.lineSpacing,
      "--manuscript-space-before:" + before / 20 + "pt",
      "--manuscript-space-after:" + after / 20 + "pt",
    ];
    if (/^#[0-9a-f]{6}$/iu.test(resolved.color)) styles.push("color:"+resolved.color);
    const alignment = defaultAcademicAlignment(role);
    if (alignment) styles.push("text-align:" + alignment);
    if (resolved.bold || settings.academicStyles?.[role]?.bold !== undefined) styles.push("font-weight:" + (resolved.bold ? "700" : "400"));
    if (role !== "table" && role !== "quote") styles.push("margin-block:" + before / 20 + "pt " + after / 20 + "pt");
    const host = role === "footnote" || role === "endnote" ? ".tt-footnotes-box " : ".tt-prosemirror-host ";
    const rule = host + selectors[role] + "{" + styles.join(";") + "}";
    // Only the generated table caption needs table layout and generated content.
    return role === "caption" ? rule + host + ".ProseMirror table[data-manuscript-caption]::before{" +
      styles.join(";") + ";content:attr(data-manuscript-caption);display:table-caption}" : rule;
  });
  return "@scope {" + rules.join("\n") +
    ".tt-footnotes-box .tt-note-row > textarea {font-family:inherit;line-height:inherit}}";
}
