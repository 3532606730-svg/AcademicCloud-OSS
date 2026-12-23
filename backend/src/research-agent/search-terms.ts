/**
 * Search words for a topic written as a sentence. The indexes match a run of Chinese characters literally, so a whole
 * sentence finds nothing. No model takes part: names in book-title or quotation marks stay whole, the rest is cut at
 * words that only join or ask. Pure, so the form shows the researcher the same words the search uses.
 */
const NAMED = /《([^《》\n]{2,60})》|[“「『"]([^“”「」『』"\n]{2,60})[”」』"]/gu;
const HAN_RUN = /(\p{Script=Han}+)/u;
const JOINING = new Set(("的 与 和 及 以及 及其 或 或者 在 对 对于 关于 从 到 由 被 把 将 是 有 何 有何 无 如何 怎样 怎么 怎 什么 哪些 哪 是否 为何 为什么 之 其 " +
  "中的 里的 上的 下的 间的 时的 这 那 该 之间 以来 以后 以前 时期 期间 研究 探讨 考察 考证 分析 比较 对比 问题 说法 看法 观点 情况 内容 不同 异同 区别 差异 关系 方面 过程 相关 有关 进行 通过 以 并 而 但 也 都 了 着 " +
  "吗 呢 请 查 找 检索 查找 资料 文献 一些 各种 主要 具体").split(" "));
const TRAILING = new Set("中 里 上 下 间 时 后 前 内 外".split(" "));
const PERIODS = new Set(("先秦 秦汉 两汉 汉代 魏晋 南北朝 隋唐 唐代 唐宋 宋代 两宋 宋元 元代 元朝 明代 明朝 明清 清代 清朝 晚清 民国 古代 近代 近现代 现代 当代 " +
  "中国 世界 历史").split(" "));
const STOP = new Set(("a an the of and or in on at for to from by with as into about between among during after before under over versus vs via how what " +
  "which who whom whose why when where did does do is are was were be been being has have had can could should would may might it its their his her this " +
  "that these those than not no study studies research analysis comparison question find show list compare explain describe").split(" "));

function parts(text: string) {
  const names: string[] = [], phrases: string[] = [], words: string[] = [];
  const rest = text.normalize("NFC").replace(NAMED, (_, title?: string, quoted?: string) => {
    names.push((title ?? quoted ?? "").trim());
    return "\n";
  });
  for (const [index, run] of rest.split(HAN_RUN).entries()) {
    if (index % 2) {
      let group: string[] = [];
      const flush = () => {
        while (group.length > 1 && TRAILING.has(group.at(-1)!)) group.pop();
        const whole = group.join("");
        if (whole.length > 1 && whole.length <= 8 && !PERIODS.has(whole)) phrases.push(whole);
        if (whole.length > 3) {
          let single = "";
          for (const word of [...group, ""]) {
            if (word.length === 1) { single += word; continue; }
            words.push(...[single, word].filter(found => found.length > 1 && found !== whole && !PERIODS.has(found)));
            single = "";
          }
        }
        group = [];
      };
      for (const { segment } of new Intl.Segmenter("zh", { granularity: "word" }).segment(run)) {
        if (JOINING.has(segment)) flush(); else group.push(segment);
      }
      flush();
      continue;
    }
    for (const piece of run.split(/[^\p{L}\p{N}\p{M}'’\-\s]+|\n/u)) {
      let group: string[] = [];
      const flush = () => {
        const whole = group.join(" ");
        if (whole.length > 2 && /\p{L}/u.test(whole)) {
          if (group.length <= 4) phrases.push(whole);
          if (group.length > 2) words.push(...group.filter(word => word.length > 4 && /\p{L}/u.test(word)));
        }
        group = [];
      };
      for (const word of piece.split(/\s+/u)) {
        if (!word || STOP.has(word.toLowerCase())) flush(); else group.push(word);
      }
      flush();
    }
  }
  return { names, phrases, words };
}

function distinct(terms: readonly string[]): string[] {
  const seen = new Set<string>();
  return terms.filter(term => { const key = term.toLowerCase(); return !!term && !seen.has(key) && !!seen.add(key); });
}

/** Most telling words first: names, then phrases, then the words inside longer phrases. */
export function searchTerms(topic: string, question = "", limit = 12): string[] {
  const [first, second] = [parts(topic), parts(question === topic ? "" : question)];
  const terms = distinct([...first.names, ...first.phrases, ...second.names, ...second.phrases, ...first.words, ...second.words]);
  return terms.length ? terms.slice(0, limit) : [topic.trim()].filter(Boolean);
}

/** One query for catalogues and databases, and a simpler one for when it finds nothing. */
export function databaseQueries(topic: string): string[] {
  const { names, phrases, words } = parts(topic);
  const main = distinct([...names, ...phrases]);
  // Proper names tell more than the words around them, and longer phrases more than short ones.
  const weight = (phrase: string) => phrase.length + (/\p{Lu}/u.test(phrase) && !topic.startsWith(phrase) ? 100 : 0);
  const telling = names[0] ?? [...phrases].sort((a, b) => weight(b) - weight(a))[0];
  return distinct([main.slice(0, 5).join(" ") || topic.trim(), main.length > 1 ? telling! : distinct(words).slice(0, 5).join(" ")]);
}
