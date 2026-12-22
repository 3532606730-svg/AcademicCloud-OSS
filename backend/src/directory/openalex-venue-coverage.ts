/** Public catalogue coverage shown by both the handbook and source registry. */
export const openAlexVenueDescriptions: Readonly<Record<string, readonly [string, string]>> = {
  openalex_cambridge_journals: ["剑桥大学出版社作为首发期刊出版者的论文（含《中国季刊》）", "Journal articles whose primary journal publisher is Cambridge University Press, including The China Quarterly"],
  openalex_oxford_books: ["牛津学术在线中采用 acprof:oso 标识的专著和章节", "Oxford Scholarship Online books and chapters with legacy acprof:oso DOIs"],
  openalex_springer_link: ["SpringerLink 的 Journal of Chinese Political Science", "Journal of Chinese Political Science on SpringerLink"],
  openalex_wiley_online: ["Wiley Online Library 的 The Economic History Review", "The Economic History Review on Wiley Online Library"],
  openalex_taylor_francis_journals: ["Taylor & Francis Online 的 Eurasian Geography and Economics", "Eurasian Geography and Economics on Taylor & Francis Online"],
  openalex_taylor_francis_books: ["Taylor & Francis eBooks 平台的专著和章节", "Books and chapters in the Taylor & Francis eBooks source"],
  openalex_brill_books: ["Brill 出版的专著和书中章节", "Books and chapters published by Brill"],
  openalex_oecd_ilibrary: ["OECD 出版并登记 10.1787 系列 DOI 的出版物", "OECD publications with 10.1787 DOIs"],
  openalex_ssrn_papers: ["SSRN Electronic Journal 的首发书目", "Works with SSRN Electronic Journal as their primary source"],
  openalex_airiti_library: ["华艺 Sports & Exercise Research（ISSN 1563-3470）", "Sports & Exercise Research on Airiti Library (ISSN 1563-3470)"],
  openalex_science_press: ["科学出版社出版物目录（未核实科学文库收录）", "Science Press publications, with ScienceReading membership unverified"],
  openalex_ssap_xianxiao: ["社会科学文献出版社出版物目录（未核实先晓书院收录）", "Social Sciences Academic Press publications, with Xianxiao membership unverified"],
  openalex_ia_scholar: ["Internet Archive 一般存档记录（未核实 Scholar 收录）", "Internet Archive repository locations, with Scholar membership unverified"],
  openalex_highwire_press: ["具有 HighWire Press Open Archive 馆藏位置的作品", "Works with a HighWire Press Open Archive location"],
};

export function openAlexVenueCoverage(key: string): readonly [string, string] | undefined {
  const scope = openAlexVenueDescriptions[key];
  return scope && [
    `通过 OpenAlex 检索${scope[0]}。可查书目及获准提供的摘要，原文阅览与订阅条件请到原站逐项核对。`,
    `Search OpenAlex metadata for ${scope[1]}. Available licensed abstracts are included. Check the original site for full text and subscription access.`,
  ];
}

export const unboundOpenAlexHandbookEntries: Readonly<Record<string, string>> = {};
