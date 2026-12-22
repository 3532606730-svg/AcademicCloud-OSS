/**
 * ADR-079: deterministic historical chronology conversion from a versioned, curated dataset.
 * Preserves calendar boundaries, overlapping CE/Hijri ranges, parallel regimes, and homonymous reign titles
 * without guessing or fabricating dates. Pure computation: no network, no database, no model calls.
 */
import { foldHan } from "./han-fold.js";

export const CHRONOLOGY_DATASET_VERSION = "academiccloud-chronology-v1";
export const CHRONOLOGY_DATASET_NOTE =
  "Selected East and Inner Asian reign titles, astronomical CE/BCE year numbering, the 60-year sexagenary cycle (干支), and arithmetic tabular Hijri conversion. Reign-title results are year-level correspondences. An empty match describes this table's coverage only. Observational Hijri dates may differ by one or two days.";

export interface ReignEra {
  readonly regime: string;
  readonly ruler: string;
  readonly era: string;
  /** First calendar year (元年) in proleptic Gregorian / Julian CE (astronomical year: 1 = 1 CE, 0 = 1 BCE, -1 = 2 BCE). */
  readonly startYear: number;
  /** Final calendar year of this reign title. */
  readonly endYear: number;
  readonly aliases?: readonly string[];
  readonly note?: string;
}

const STEMS = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛", "壬", "癸"] as const;
const BRANCHES = ["子", "丑", "寅", "卯", "辰", "巳", "午", "未", "申", "酉", "戌", "亥"] as const;
const ZODIAC = ["鼠", "牛", "虎", "兔", "龙", "蛇", "马", "羊", "猴", "鸡", "狗", "猪"] as const;

export const REIGN_ERAS: readonly ReignEra[] = Object.freeze([
  // --- Han & Tang key milestones ---
  { regime: "西汉", ruler: "汉武帝", era: "建元", startYear: -139, endYear: -134 },
  { regime: "西汉", ruler: "汉武帝", era: "元狩", startYear: -121, endYear: -116 },
  { regime: "西汉", ruler: "汉武帝", era: "太初", startYear: -103, endYear: -100 },
  { regime: "东汉", ruler: "汉光武帝", era: "建武", startYear: 25, endYear: 56 },
  { regime: "唐", ruler: "唐高祖", era: "武德", startYear: 618, endYear: 626 },
  { regime: "唐", ruler: "唐太宗", era: "贞观", startYear: 627, endYear: 649 },
  { regime: "唐", ruler: "唐高宗", era: "永徽", startYear: 650, endYear: 655 },
  { regime: "唐", ruler: "唐玄宗", era: "开元", startYear: 713, endYear: 741 },
  { regime: "唐", ruler: "唐玄宗", era: "天宝", startYear: 742, endYear: 756 },
  { regime: "唐", ruler: "唐宪宗", era: "元和", startYear: 806, endYear: 820 },

  // --- Liao (辽) ---
  { regime: "辽", ruler: "辽太祖", era: "神册", startYear: 916, endYear: 922 },
  { regime: "辽", ruler: "辽太宗", era: "会同", startYear: 938, endYear: 947 },
  { regime: "辽", ruler: "辽圣宗", era: "统和", startYear: 983, endYear: 1012 },
  { regime: "辽", ruler: "辽圣宗", era: "开泰", startYear: 1012, endYear: 1021 },
  { regime: "辽", ruler: "辽圣宗", era: "太平", startYear: 1021, endYear: 1031 },
  { regime: "辽", ruler: "辽兴宗", era: "重熙", startYear: 1032, endYear: 1055 },
  { regime: "辽", ruler: "辽道宗", era: "清宁", startYear: 1055, endYear: 1064 },
  { regime: "辽", ruler: "辽道宗", era: "咸雍", startYear: 1065, endYear: 1074 },
  { regime: "辽", ruler: "辽道宗", era: "大康", startYear: 1075, endYear: 1084, aliases: ["太康"] },
  { regime: "辽", ruler: "辽道宗", era: "大安", startYear: 1085, endYear: 1094 },
  { regime: "辽", ruler: "辽道宗", era: "寿昌", startYear: 1095, endYear: 1101, aliases: ["寿隆"] },
  { regime: "辽", ruler: "辽天祚帝", era: "乾统", startYear: 1101, endYear: 1110 },
  { regime: "辽", ruler: "辽天祚帝", era: "天庆", startYear: 1111, endYear: 1120 },
  { regime: "辽", ruler: "辽天祚帝", era: "保大", startYear: 1121, endYear: 1125 },

  // --- Northern & Southern Song (北宋·南宋) ---
  { regime: "北宋", ruler: "宋太祖", era: "建隆", startYear: 960, endYear: 963 },
  { regime: "北宋", ruler: "宋太祖", era: "开宝", startYear: 968, endYear: 976 },
  { regime: "北宋", ruler: "宋太宗", era: "太平兴国", startYear: 976, endYear: 984 },
  { regime: "北宋", ruler: "宋真宗", era: "景德", startYear: 1004, endYear: 1007 },
  { regime: "北宋", ruler: "宋真宗", era: "大中祥符", startYear: 1008, endYear: 1016 },
  { regime: "北宋", ruler: "宋仁宗", era: "庆历", startYear: 1041, endYear: 1048 },
  { regime: "北宋", ruler: "宋仁宗", era: "嘉祐", startYear: 1056, endYear: 1063 },
  { regime: "北宋", ruler: "宋神宗", era: "熙宁", startYear: 1068, endYear: 1077 },
  { regime: "北宋", ruler: "宋神宗", era: "元丰", startYear: 1078, endYear: 1085 },
  { regime: "北宋", ruler: "宋哲宗", era: "元祐", startYear: 1086, endYear: 1094 },
  { regime: "北宋", ruler: "宋徽宗", era: "崇宁", startYear: 1102, endYear: 1106 },
  { regime: "北宋", ruler: "宋徽宗", era: "政和", startYear: 1111, endYear: 1118 },
  { regime: "北宋", ruler: "宋徽宗", era: "宣和", startYear: 1119, endYear: 1125 },
  { regime: "北宋", ruler: "宋钦宗", era: "靖康", startYear: 1126, endYear: 1127 },
  { regime: "南宋", ruler: "宋高宗", era: "建炎", startYear: 1127, endYear: 1130 },
  { regime: "南宋", ruler: "宋高宗", era: "绍兴", startYear: 1131, endYear: 1162 },
  { regime: "南宋", ruler: "宋孝宗", era: "隆兴", startYear: 1163, endYear: 1164 },
  { regime: "南宋", ruler: "宋孝宗", era: "乾道", startYear: 1165, endYear: 1173 },
  { regime: "南宋", ruler: "宋孝宗", era: "淳熙", startYear: 1174, endYear: 1189 },
  { regime: "南宋", ruler: "宋光宗", era: "绍熙", startYear: 1190, endYear: 1194 },
  { regime: "南宋", ruler: "宋宁宗", era: "庆元", startYear: 1195, endYear: 1200 },
  { regime: "南宋", ruler: "宋宁宗", era: "嘉泰", startYear: 1201, endYear: 1204 },
  { regime: "南宋", ruler: "宋宁宗", era: "开禧", startYear: 1205, endYear: 1207 },
  { regime: "南宋", ruler: "宋宁宗", era: "嘉定", startYear: 1208, endYear: 1224 },
  { regime: "南宋", ruler: "宋理宗", era: "宝庆", startYear: 1225, endYear: 1227 },
  { regime: "南宋", ruler: "宋理宗", era: "绍定", startYear: 1228, endYear: 1233 },
  { regime: "南宋", ruler: "宋理宗", era: "端平", startYear: 1234, endYear: 1236 },
  { regime: "南宋", ruler: "宋理宗", era: "嘉熙", startYear: 1237, endYear: 1240 },
  { regime: "南宋", ruler: "宋理宗", era: "淳祐", startYear: 1241, endYear: 1252 },
  { regime: "南宋", ruler: "宋理宗", era: "宝祐", startYear: 1253, endYear: 1258 },
  { regime: "南宋", ruler: "宋理宗", era: "开庆", startYear: 1259, endYear: 1259 },
  { regime: "南宋", ruler: "宋理宗", era: "景定", startYear: 1260, endYear: 1264 },
  { regime: "南宋", ruler: "宋度宗", era: "咸淳", startYear: 1265, endYear: 1274 },
  { regime: "南宋", ruler: "宋恭帝", era: "德祐", startYear: 1275, endYear: 1276 },
  { regime: "南宋", ruler: "宋端宗", era: "景炎", startYear: 1276, endYear: 1278 },
  { regime: "南宋", ruler: "宋卫王", era: "祥兴", startYear: 1278, endYear: 1279 },

  // --- Western Xia (西夏, key Mongol-era overlap & founding) ---
  { regime: "西夏", ruler: "夏景宗", era: "天授礼法延祚", startYear: 1038, endYear: 1048 },
  { regime: "西夏", ruler: "夏仁宗", era: "乾祐", startYear: 1170, endYear: 1193 },
  { regime: "西夏", ruler: "夏桓宗", era: "天庆", startYear: 1194, endYear: 1206 },
  { regime: "西夏", ruler: "夏襄宗", era: "应天", startYear: 1206, endYear: 1209 },
  { regime: "西夏", ruler: "夏襄宗", era: "皇建", startYear: 1210, endYear: 1211 },
  { regime: "西夏", ruler: "夏神宗", era: "光定", startYear: 1211, endYear: 1223 },
  { regime: "西夏", ruler: "夏献宗", era: "乾定", startYear: 1223, endYear: 1226 },
  { regime: "西夏", ruler: "夏末帝", era: "宝义", startYear: 1226, endYear: 1227 },

  // --- Jin Dynasty (金, complete) ---
  { regime: "金", ruler: "金太祖", era: "收国", startYear: 1115, endYear: 1116 },
  { regime: "金", ruler: "金太祖", era: "天辅", startYear: 1117, endYear: 1123 },
  { regime: "金", ruler: "金太宗", era: "天会", startYear: 1123, endYear: 1137 },
  { regime: "金", ruler: "金熙宗", era: "天眷", startYear: 1138, endYear: 1140 },
  { regime: "金", ruler: "金熙宗", era: "皇统", startYear: 1141, endYear: 1149 },
  { regime: "金", ruler: "海陵王", era: "天德", startYear: 1149, endYear: 1153 },
  { regime: "金", ruler: "海陵王", era: "贞元", startYear: 1153, endYear: 1156 },
  { regime: "金", ruler: "海陵王", era: "正隆", startYear: 1156, endYear: 1161 },
  { regime: "金", ruler: "金世宗", era: "大定", startYear: 1161, endYear: 1189 },
  { regime: "金", ruler: "金章宗", era: "明昌", startYear: 1190, endYear: 1196 },
  { regime: "金", ruler: "金章宗", era: "承安", startYear: 1196, endYear: 1200 },
  { regime: "金", ruler: "金章宗", era: "泰和", startYear: 1201, endYear: 1208 },
  { regime: "金", ruler: "卫绍王", era: "大安", startYear: 1209, endYear: 1211 },
  { regime: "金", ruler: "卫绍王", era: "崇庆", startYear: 1212, endYear: 1213 },
  { regime: "金", ruler: "卫绍王", era: "至宁", startYear: 1213, endYear: 1213 },
  { regime: "金", ruler: "金宣宗", era: "贞祐", startYear: 1213, endYear: 1217 },
  { regime: "金", ruler: "金宣宗", era: "兴定", startYear: 1217, endYear: 1222 },
  { regime: "金", ruler: "金宣宗", era: "元光", startYear: 1222, endYear: 1223 },
  { regime: "金", ruler: "金哀宗", era: "正大", startYear: 1224, endYear: 1232 },
  { regime: "金", ruler: "金哀宗", era: "开兴", startYear: 1232, endYear: 1232 },
  { regime: "金", ruler: "金哀宗", era: "天兴", startYear: 1232, endYear: 1234 },

  // --- Mongol Empire & Yuan Dynasty (大蒙古国·元·北元, complete) ---
  { regime: "大蒙古国", ruler: "元太祖（成吉思汗）", era: "太祖", startYear: 1206, endYear: 1227, aliases: ["成吉思汗"], note: "无正式汉式年号，史籍按即位纪年（丙寅元年＝1206）" },
  { regime: "大蒙古国", ruler: "拖雷监国", era: "拖雷监国", startYear: 1228, endYear: 1229, note: "戊子至己丑监国" },
  { regime: "大蒙古国", ruler: "元太宗（窝阔台）", era: "太宗", startYear: 1229, endYear: 1241, aliases: ["窝阔台"] },
  { regime: "大蒙古国", ruler: "乃马真后称制", era: "乃马真后", startYear: 1242, endYear: 1246, aliases: ["昭慈皇后"] },
  { regime: "大蒙古国", ruler: "元定宗（贵由）", era: "定宗", startYear: 1246, endYear: 1248, aliases: ["贵由"] },
  { regime: "大蒙古国", ruler: "海迷失后称制", era: "海迷失后", startYear: 1249, endYear: 1251 },
  { regime: "大蒙古国", ruler: "元宪宗（蒙哥）", era: "宪宗", startYear: 1251, endYear: 1259, aliases: ["蒙哥"] },
  { regime: "元", ruler: "元世祖（忽必烈）", era: "中统", startYear: 1260, endYear: 1264, note: "1264年八月改元至元" },
  { regime: "元", ruler: "元世祖（忽必烈）", era: "至元", startYear: 1264, endYear: 1294, aliases: ["前至元"], note: "世祖至元（1264–1294），须与顺帝后至元（1335–1340）区分" },
  { regime: "元", ruler: "元成宗（铁穆耳）", era: "元贞", startYear: 1295, endYear: 1297 },
  { regime: "元", ruler: "元成宗（铁穆耳）", era: "大德", startYear: 1297, endYear: 1307 },
  { regime: "元", ruler: "元武宗（海山）", era: "至大", startYear: 1308, endYear: 1311 },
  { regime: "元", ruler: "元仁宗（爱育黎拔力八达）", era: "皇庆", startYear: 1312, endYear: 1313 },
  { regime: "元", ruler: "元仁宗（爱育黎拔力八达）", era: "延祐", startYear: 1314, endYear: 1320 },
  { regime: "元", ruler: "元英宗（硕德八刺）", era: "至治", startYear: 1321, endYear: 1323 },
  { regime: "元", ruler: "元泰定帝（也孙铁木儿）", era: "泰定", startYear: 1324, endYear: 1328 },
  { regime: "元", ruler: "元泰定帝（也孙铁木儿）", era: "致和", startYear: 1328, endYear: 1328 },
  { regime: "元", ruler: "元天顺帝（阿速吉八）", era: "天顺", startYear: 1328, endYear: 1328, note: "上都政权短年号，须与明英宗天顺（1457–1464）区分" },
  { regime: "元", ruler: "元文宗（图帖睦尔）", era: "天历", startYear: 1328, endYear: 1330 },
  { regime: "元", ruler: "元文宗（图帖睦尔）", era: "至顺", startYear: 1330, endYear: 1333 },
  { regime: "元", ruler: "元顺帝（妥懽帖睦尔）", era: "元统", startYear: 1333, endYear: 1335 },
  { regime: "元", ruler: "元顺帝（妥懽帖睦尔）", era: "至元", startYear: 1335, endYear: 1340, aliases: ["后至元"], note: "顺帝后至元（1335–1340），须与世祖至元（1264–1294）区分" },
  { regime: "元", ruler: "元顺帝（妥懽帖睦尔）", era: "至正", startYear: 1341, endYear: 1370, note: "1368年退出大都，北元仍用至正至1370年" },
  { regime: "北元", ruler: "元昭宗（爱猷识理达腊）", era: "宣光", startYear: 1371, endYear: 1379 },
  { regime: "北元", ruler: "元天元帝（脱古思帖木儿）", era: "天元", startYear: 1379, endYear: 1388 },

  // --- Ming Dynasty (明, complete) ---
  { regime: "明", ruler: "明太祖", era: "洪武", startYear: 1368, endYear: 1398 },
  { regime: "明", ruler: "明惠帝", era: "建文", startYear: 1399, endYear: 1402 },
  { regime: "明", ruler: "明成祖", era: "永乐", startYear: 1403, endYear: 1424 },
  { regime: "明", ruler: "明仁宗", era: "洪熙", startYear: 1425, endYear: 1425 },
  { regime: "明", ruler: "明宣宗", era: "宣德", startYear: 1426, endYear: 1435 },
  { regime: "明", ruler: "明英宗", era: "正统", startYear: 1436, endYear: 1449 },
  { regime: "明", ruler: "明代宗", era: "景泰", startYear: 1450, endYear: 1457 },
  { regime: "明", ruler: "明英宗", era: "天顺", startYear: 1457, endYear: 1464, note: "明英宗复辟年号，须与元天顺（1328）区分" },
  { regime: "明", ruler: "明宪宗", era: "成化", startYear: 1465, endYear: 1487 },
  { regime: "明", ruler: "明孝宗", era: "弘治", startYear: 1488, endYear: 1505 },
  { regime: "明", ruler: "明武宗", era: "正德", startYear: 1506, endYear: 1521 },
  { regime: "明", ruler: "明世宗", era: "嘉靖", startYear: 1522, endYear: 1566 },
  { regime: "明", ruler: "明穆宗", era: "隆庆", startYear: 1567, endYear: 1572 },
  { regime: "明", ruler: "明神宗", era: "万历", startYear: 1573, endYear: 1620 },
  { regime: "明", ruler: "明光宗", era: "泰昌", startYear: 1620, endYear: 1620 },
  { regime: "明", ruler: "明熹宗", era: "天启", startYear: 1621, endYear: 1627 },
  { regime: "明", ruler: "明思宗", era: "崇祯", startYear: 1628, endYear: 1644 },

  // --- Later Jin & Qing Dynasty (后金·清, complete) ---
  { regime: "后金", ruler: "清太祖（努尔哈赤）", era: "天命", startYear: 1616, endYear: 1626 },
  { regime: "后金", ruler: "清太宗（皇太极）", era: "天聪", startYear: 1627, endYear: 1636 },
  { regime: "清", ruler: "清太宗（皇太极）", era: "崇德", startYear: 1636, endYear: 1643 },
  { regime: "清", ruler: "清世祖", era: "顺治", startYear: 1644, endYear: 1661 },
  { regime: "清", ruler: "清圣祖", era: "康熙", startYear: 1662, endYear: 1722 },
  { regime: "清", ruler: "清世宗", era: "雍正", startYear: 1723, endYear: 1735 },
  { regime: "清", ruler: "清高宗", era: "乾隆", startYear: 1736, endYear: 1795 },
  { regime: "清", ruler: "清仁宗", era: "嘉庆", startYear: 1796, endYear: 1820 },
  { regime: "清", ruler: "清宣宗", era: "道光", startYear: 1821, endYear: 1850 },
  { regime: "清", ruler: "清文宗", era: "咸丰", startYear: 1851, endYear: 1861 },
  { regime: "清", ruler: "清穆宗", era: "同治", startYear: 1862, endYear: 1874 },
  { regime: "清", ruler: "清德宗", era: "光绪", startYear: 1875, endYear: 1908 },
  { regime: "清", ruler: "清末帝", era: "宣统", startYear: 1909, endYear: 1911 },

  // --- Republic of China (民国) ---
  { regime: "中华民国", ruler: "民国纪年", era: "民国", startYear: 1912, endYear: 2100 },
]);

const foldKey = (text: string): string => foldHan(text.normalize("NFKC").trim()).replace(/\s+/gu, "");

/** Astronomical year (1 = 1 CE, 0 = 1 BCE, -1 = 2 BCE) to human-readable CE/BCE label. */
export function formatCeYear(year: number): string {
  return year >= 1 ? `${year} CE` : `${1 - year} BCE`;
}

/** Exact 60-year Sexagenary cycle (干支) and zodiac animal for any astronomical CE year (year 4 CE = 甲子). */
export function ceToGanzhi(year: number): { ganzhi: string; stem: string; branch: string; zodiac: string; cycleIndex: number } {
  const index = (((year - 4) % 60) + 60) % 60;
  const stem = STEMS[index % 10]!;
  const branch = BRANCHES[index % 12]!;
  const zodiac = ZODIAC[index % 12]!;
  return { ganzhi: `${stem}${branch}`, stem, branch, zodiac, cycleIndex: index + 1 };
}

/**
 * Arithmetic tabular Islamic (Hijri) calendar to Julian Day Number (epoch 622-07-16 Julian = JDN 1948440).
 * Standard 30-year cycle with leap years at positions 2,5,7,10,13,16,18,21,24,26,29.
 */
function hijriToJdn(year: number, month: number, day: number): number {
  return (
    day +
    Math.ceil(29.5 * (month - 1)) +
    (year - 1) * 354 +
    Math.floor((3 + 11 * year) / 30) +
    1948439
  );
}

/** Julian Day Number to calendar date (Julian calendar before 1582-10-15, Gregorian on/after 1582-10-15). */
function jdnToCalendarDate(jdn: number): { year: number; month: number; day: number; calendar: "julian" | "gregorian"; iso: string } {
  const calendar: "julian" | "gregorian" = jdn >= 2299161 ? "gregorian" : "julian";
  let a = jdn;
  if (calendar === "gregorian") {
    const alpha = Math.floor((jdn - 1867216.25) / 36524.25);
    a = jdn + 1 + alpha - Math.floor(alpha / 4);
  }
  const b = a + 1524;
  const c = Math.floor((b - 122.1) / 365.25);
  const d = Math.floor(365.25 * c);
  const e = Math.floor((b - d) / 30.6001);
  const day = b - d - Math.floor(30.6001 * e);
  const month = e < 14 ? e - 1 : e - 13;
  const year = month > 2 ? c - 4716 : c - 4715;
  const pad = (n: number) => String(Math.abs(n)).padStart(2, "0");
  const iso = `${year >= 1 ? String(year).padStart(4, "0") : `-${String(1 - year).padStart(4, "0")}`}-${pad(month)}-${pad(day)}`;
  return { year, month, day, calendar, iso };
}

export function hijriYearToCeRange(hijriYear: number) {
  const startJdn = hijriToJdn(hijriYear, 1, 1);
  const nextStartJdn = hijriToJdn(hijriYear + 1, 1, 1);
  const endJdn = nextStartJdn - 1;
  const start = jdnToCalendarDate(startJdn);
  const end = jdnToCalendarDate(endJdn);
  const overlappingCeYears = start.year === end.year ? [start.year] : [start.year, end.year];
  return {
    hijriYear,
    startDate: start.iso,
    endDate: end.iso,
    calendar: start.calendar === end.calendar ? start.calendar : "julian_to_gregorian_transition",
    overlappingCeYears,
    note: "Tabular arithmetic Hijri conversion; actual lunar sighting may vary by ±1–2 days.",
  };
}

/** Return all Hijri (AH) years whose span overlaps the given astronomical CE year (for year >= 622). */
export function ceYearToHijriYears(ceYear: number): Array<{ hijriYear: number; startDate: string; endDate: string }> {
  if (ceYear < 622) return [];
  const approx = Math.floor(((ceYear - 622) * 365.2425) / 354.367) + 1;
  const overlapping: Array<{ hijriYear: number; startDate: string; endDate: string }> = [];
  for (let ah = Math.max(1, approx - 2); ah <= approx + 2; ah++) {
    const range = hijriYearToCeRange(ah);
    if (range.overlappingCeYears.includes(ceYear)) {
      overlapping.push({ hijriYear: ah, startDate: range.startDate, endDate: range.endDate });
    }
  }
  return overlapping;
}

export function reignToCe(reignTitle: string, reignYear: number, dynasty?: string) {
  const targetEra = foldKey(reignTitle);
  const targetRegime = dynasty ? foldKey(dynasty) : null;
  const candidates = REIGN_ERAS.filter((entry) => {
    const names = [entry.era, ...(entry.aliases ?? [])].map(foldKey);
    if (!names.includes(targetEra)) return false;
    if (targetRegime && !foldKey(entry.regime).includes(targetRegime) && !foldKey(entry.ruler).includes(targetRegime)) return false;
    return true;
  });

  const matches = candidates.map((entry) => {
    const maxYear = entry.endYear - entry.startYear + 1;
    const ceYear = entry.startYear + reignYear - 1;
    const withinRange = reignYear >= 1 && reignYear <= maxYear;
    const ganzhi = ceToGanzhi(ceYear);
    return {
      regime: entry.regime,
      ruler: entry.ruler,
      era: entry.era,
      reignYear,
      spanYears: `${formatCeYear(entry.startYear)}–${formatCeYear(entry.endYear)} (1–${maxYear}年)`,
      withinRecordedSpan: withinRange,
      ceYear: withinRange ? ceYear : null,
      ceLabel: withinRange ? formatCeYear(ceYear) : null,
      ganzhi: withinRange ? ganzhi.ganzhi : null,
      zodiac: withinRange ? ganzhi.zodiac : null,
      overlappingHijriYears: withinRange ? ceYearToHijriYears(ceYear) : [],
      ...(entry.note ? { note: entry.note } : {}),
    };
  });

  const validMatches = matches.filter((m) => m.withinRecordedSpan);
  return {
    datasetVersion: CHRONOLOGY_DATASET_VERSION,
    mode: "reign_to_ce" as const,
    query: { reignTitle, reignYear, ...(dynasty ? { dynasty } : {}) },
    ambiguous: validMatches.length > 1,
    matches,
    calendarNote: "Traditional Chinese lunar years typically begin in late January or February and end in January/February of the following CE year.",
  };
}

export function ceToHistorical(year: number) {
  const ganzhi = ceToGanzhi(year);
  const eras = REIGN_ERAS.filter((entry) => year >= entry.startYear && year <= entry.endYear).map((entry) => ({
    regime: entry.regime,
    ruler: entry.ruler,
    era: entry.era,
    reignYear: year - entry.startYear + 1,
    label: `${entry.regime}${entry.era}${year - entry.startYear + 1 === 1 ? "元" : year - entry.startYear + 1}年`,
    ...(entry.note ? { note: entry.note } : {}),
  }));
  return {
    datasetVersion: CHRONOLOGY_DATASET_VERSION,
    mode: "ce_to_historical" as const,
    ceYear: year,
    ceLabel: formatCeYear(year),
    ...ganzhi,
    eras,
    overlappingHijriYears: ceYearToHijriYears(year),
    calendarNote: "Lunar year boundaries cross into early January/February of the next CE year; mid-year era changes (改元) list both eras active in that CE year.",
  };
}

export function ganzhiLookup(ganzhiInput: string, startYear: number, endYear: number) {
  const target = foldKey(ganzhiInput);
  const stem = STEMS.findIndex(value => value === target[0]);
  const branch = BRANCHES.findIndex(value => value === target[1]);
  const valid = target.length === 2 && stem >= 0 && branch >= 0 && stem % 2 === branch % 2;
  if (!valid) {
    return {
      datasetVersion: CHRONOLOGY_DATASET_VERSION,
      mode: "ganzhi_lookup" as const,
      validGanzhi: false,
      query: { ganzhi: ganzhiInput, startYear, endYear },
      matches: [],
    };
  }
  const matches: Array<{ ceYear: number; ceLabel: string; ganzhi: string; eras: string[] }> = [];
  for (let y = startYear; y <= endYear; y++) {
    const info = ceToGanzhi(y);
    if (info.ganzhi === target) {
      const eras = REIGN_ERAS.filter((e) => y >= e.startYear && y <= e.endYear).map(
        (e) => `${e.regime}${e.era}${y - e.startYear + 1 === 1 ? "元" : y - e.startYear + 1}年`,
      );
      matches.push({ ceYear: y, ceLabel: formatCeYear(y), ganzhi: target, eras });
    }
  }
  return {
    datasetVersion: CHRONOLOGY_DATASET_VERSION,
    mode: "ganzhi_lookup" as const,
    validGanzhi: true,
    query: { ganzhi: target, startYear, endYear },
    matches,
  };
}
