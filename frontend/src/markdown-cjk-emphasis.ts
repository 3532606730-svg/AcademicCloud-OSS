import { attention } from "micromark-core-commonmark";
import type { Code, Construct, Extension } from "micromark-util-types";

const ASTERISK = 42;
// Characters outside the basic plane arrive as two halves. Rare Han characters are the common case.
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\p{Script=Hangul}\u3001-\u303f\ufe30-\ufe4f\uff01-\uffef\ud800-\udfff]/u;

function side(code: Code) {
  if (code === null || code < 0) return "space";
  const character = String.fromCharCode(code);
  return /\s/u.test(character) ? "space" : CJK.test(character) ? "cjk" : /[\p{P}\p{S}]/u.test(character) ? "mark" : "letter";
}

/**
 * CommonMark reads ** between a punctuation mark and a letter as plain asterisks, so **「原文」**一句 stays unformatted.
 * Chinese has no space to put there. Next to CJK text a run of two or more asterisks therefore opens and closes like next to a letter.
 * A single asterisk keeps the original rule, because it also serves as a note mark.
 */
const strongInCjk: Construct = {
  name: "attention",
  resolveAll: attention.resolveAll!,
  tokenize(effects, ok, nok) {
    const before = side(this.previous);
    let size = 0;
    const run = (code: Code) => {
      if (code === ASTERISK) {
        effects.consume(code);
        size++;
        return run;
      }
      const after = side(code);
      if (size < 2 || (before !== "cjk" && after !== "cjk")) return nok(code);
      const token = effects.exit("attentionSequence");
      token._open = after !== "space" && (after !== "mark" || before !== "letter");
      token._close = before !== "space" && (before !== "mark" || after !== "letter");
      return ok(code);
    };
    return code => {
      effects.enter("attentionSequence");
      return run(code);
    };
  },
};

/** remark plugin. The parser tries this construct first and falls back to its own rule. */
export function cjkEmphasis(this: { data(): object }) {
  const data = this.data() as { micromarkExtensions?: Extension[] };
  (data.micromarkExtensions ??= []).push({ text: { [ASTERISK]: strongInCjk } });
}
