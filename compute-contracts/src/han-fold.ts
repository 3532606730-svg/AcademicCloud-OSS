import { HAN_FOLD_PAIRS } from "./han-fold-data.js";
export { HAN_FOLD_PAIRS } from "./han-fold-data.js";

/**
 * Traditional-to-simplified folding of single Han characters for search (ADR-059 amendment), from OpenCC's character table. Index terms,
 * queries and snippet matching all fold, so a simplified query finds a traditional source and the reverse. Evidence and displayed text
 * are never folded.
 *
 * Every pair maps one BMP code unit to one, so folding keeps a string's length and offsets: a match found in folded text is the same
 * range in the original. The table is resolved so that folding twice equals folding once.
 */
const FOLD = new Uint16Array(0x10000);
for (let i = 0; i < HAN_FOLD_PAIRS.length; i += 2) FOLD[HAN_FOLD_PAIRS.charCodeAt(i)] = HAN_FOLD_PAIRS.charCodeAt(i + 1);

const MAY_FOLD = /[㐀-鿿豈-﫿]/u;

function substitute(text: string, table: Uint16Array): string {
  if (!MAY_FOLD.test(text)) return text;
  let folded = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const replacement = table[text.charCodeAt(i)];
    if (!replacement) continue;
    folded += text.slice(start, i) + String.fromCharCode(replacement);
    start = i + 1;
  }
  return start ? folded + text.slice(start) : text;
}

export function foldHan(text: string): string {
  return substitute(text, FOLD);
}

/** Curated classical Chinese & historical orthographic variant equivalences (异体字 / 古今字) on top of OpenCC han-fold. */
const HISTORICAL_VARIANTS: Readonly<Record<string, string>> = Object.freeze({
  "鬬": "斗", "鬪": "斗", "鬭": "斗",
  "峯": "峰", "羣": "群", "衆": "众", "啓": "启", "衞": "卫", "爲": "为", "眞": "真", "敎": "教",
  "卽": "即", "旣": "既", "曆": "历", "歷": "历", "勅": "敕", "勑": "敕", "敇": "敕", "臺": "台",
  "牀": "床", "竈": "灶", "麤": "粗", "邨": "村", "祕": "秘", "敍": "叙", "敘": "叙", "幷": "并",
  "併": "并", "効": "效", "佔": "占", "託": "托", "畧": "略", "嶽": "岳", "巖": "岩", "嶋": "岛",
  "島": "岛", "裏": "里", "裡": "里", "劄": "札", "剳": "札", "箚": "札", "秊": "年", "嵗": "岁",
  "歲": "岁", "彊": "强", "強": "强", "圀": "国", "國": "国", "蘓": "苏", "蘇": "苏", "躰": "体",
  "軆": "体", "體": "体", "氊": "毡", "氈": "毡", "羗": "羌", "彜": "彝", "彞": "彝", "襍": "杂",
  "雜": "杂", "閇": "闭", "閉": "闭", "濶": "阔", "闊": "阔", "滙": "汇", "匯": "汇", "畱": "留",
  "逰": "游", "遊": "游", "廻": "回", "迴": "回", "荅": "答", "筭": "算", "菓": "果", "綫": "线",
  "線": "线", "館": "馆", "舘": "馆", "畺": "疆", "隣": "邻", "鄰": "邻", "圗": "图", "圖": "图",
  "儔": "俦", "偁": "称", "稱": "称", "畣": "答", "寳": "宝", "寶": "宝", "實": "实", "寔": "实",
  "窴": "填", "塡": "填", "鎮": "镇", "鎭": "镇", "鑒": "鉴", "鑑": "鉴", "鍳": "鉴", "鐵": "铁",
  "鐡": "铁", "銕": "铁", "錄": "录", "録": "录", "萬": "万", "万": "万", "與": "与", "欤": "与",
});

// Compose the two one-to-one mappings once, in their original order. A zero
// entry copies the original code unit, including both halves of non-BMP text.
const HISTORICAL_FOLD = new Uint16Array(0x10000);
for (const [from, to] of Object.entries(HISTORICAL_VARIANTS)) HISTORICAL_FOLD[from.charCodeAt(0)] = to.charCodeAt(0);
for (let i = 0; i < HAN_FOLD_PAIRS.length; i += 2) {
  const target = HAN_FOLD_PAIRS[i + 1]!;
  HISTORICAL_FOLD[HAN_FOLD_PAIRS.charCodeAt(i)] = (HISTORICAL_VARIANTS[target] ?? target).charCodeAt(0);
}

export function foldHistoricalVariants(text: string): string {
  return substitute(text.normalize("NFKC").toLocaleLowerCase("und"), HISTORICAL_FOLD);
}

/** Number of folding pairs, for tests and diagnostics. */
export const HAN_FOLD_SIZE = HAN_FOLD_PAIRS.length / 2;
