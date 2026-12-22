/** Preserves the original script and value in compact workbench surfaces. */
export function ResearchTitle({ value, workbench }: { value: string; workbench: boolean }) {
  if (!workbench) return value;
  const script = /\p{Script=Mongolian}/u.test(value) ? "mongolian" : /\p{Script=Tibetan}/u.test(value) ? "tibetan" : /\p{Script=Arabic}/u.test(value) ? "arabic" : undefined;
  const lang = script === "mongolian" ? "mn-Mong" : script === "tibetan" ? "bo" : script === "arabic" ? "ar" : undefined;
  return <bdi className="research-title-text" dir="auto" data-script={script} lang={lang}>{value}</bdi>;
}
