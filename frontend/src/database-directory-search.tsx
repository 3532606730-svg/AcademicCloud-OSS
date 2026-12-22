import { openAlexVenueCoverage } from "../../backend/src/directory/openalex-venue-coverage.ts";
import { publicCatalogueLink } from "./database-directory-public-links.ts";
import {journalDoiUrl,journalIssn} from "../../backend/src/directory/crossref-journal-links.ts";
import {lazy,Suspense} from "react";
import {jacarKey,jacarMofaScope,jacarRecord,jacarSeriesUrl} from "../../backend/src/directory/jacar-links.ts";
import { useEffect, useRef, useState } from "react";
import { handbookSearchInput, type HandbookSearchTarget } from "../../backend/src/directory/handbook-search-targets.ts";
import type { DirectoryEntry } from "./database-directory-api.ts";
import { isJapanSearchScope, japanSearchLinks, japanSearchScopes } from "../../backend/src/directory/japan-search-links.ts";
import { imperialClassicsKey, imperialCopy, imperialManifestUrl } from "../../backend/src/directory/imperial-classics-links.ts";
import { toyoKansekiKey, toyoRecordUrl, toyoOriginalUrl } from "../../backend/src/directory/toyo-kanseki-links.ts";
import { berlinCopy, berlinSinicaKey } from "../../backend/src/directory/berlin-sinica-links.ts";
import { nclRubbingsKey, nclRubbingsPortal, nclVerifiedCopy } from "../../backend/src/directory/ncl-rubbings-links.ts";
import { palaceObject, taipeiPalaceKey } from "../../backend/src/directory/taipei-palace-links.ts";
import { kyotoBookLinks, kyotoBooksKey } from "../../backend/src/directory/kyoto-rare-book-links.ts";
import { railwayPhotoLinks } from "../../backend/src/directory/north-china-railway-links.ts";
import { ecpoPublicationUrl } from "../../backend/src/directory/ecpo-links.ts";
import { columbiaIssue,columbiaSite,linglongKey,womagHome,womagIssue,womagKey,womagQuery } from "../../backend/src/directory/womens-periodicals-links.ts";
import { isKanripoRecord,kanripoFirstJuan,kanripoKey,kanripoLicence,kanripoProject } from "../../backend/src/directory/kanripo-links.ts";
import { juyanKey,juyanCharacterScope,juyanRecord,juyanSite,singleHan } from "../../backend/src/directory/juyan-slips-links.ts";
import { isMacauKey,macauRecord } from "../../backend/src/directory/macau-digital-links.ts";
import { hansardKey,debateJson,historicEdition,hansardWebLink,parliamentAttribution,parliamentLicence } from "../../backend/src/directory/hansard-links.ts";
import { isDiscoveryKey, discoveryRecord, discoveryDescription } from "../../backend/src/directory/discovery-archive-links.ts";
import { bnfPelliotKey, bnfPelliotDataset, pelliotRecord, pelliotImage, nlcShelfmarkSearch } from "../../backend/src/directory/bnf-pelliot-links.ts";
import { tohoBooksKey, tohoUnionScope, tohoIdentity, tohoLinks, tohoTrial, tohoUnionRecord } from "../../backend/src/directory/kyoto-toho-links.ts";
import { cuhkArchiveOrigin, cuhkArchiveRecord, cuhkResourcePath, isCuhkFonds } from "../../backend/src/directory/cuhk-archive-links.ts";
import { hkulRecordUrl, isHkulKey } from "../../backend/src/directory/hkul-links.ts";
import { berkeleyRecordUrl } from "../../backend/src/directory/berkeley-links.ts";
import { BerkeleyOriginals } from "./database-directory-berkeley.tsx";
import { frusKey, frusRepository, frusSection, isFrusDocument } from "../../backend/src/directory/frus-links.ts";
import { isContentdmKey } from "../../backend/src/directory/contentdm-links.ts";
import { dilaKey, dilaLicence, dilaRecord } from "../../backend/src/directory/dila-authority-links.ts";
import { naojKey } from "../../backend/src/directory/naoj-rare-books-links.ts";
import { emuseumKey, emuseumManifest, emuseumRecord, emuseumTerms } from "../../backend/src/directory/emuseum-links.ts";
import { keioCopy,keioKey,keioRights } from "../../backend/src/directory/keio-classics-links.ts";
import { bavariaKey } from "../../backend/src/directory/bavarian-east-asia-links.ts";
import { CollectionCopy, collectionLinks } from "./database-directory-bodleian.tsx";
import { CtextEdition } from "./database-directory-ctext.tsx";
import type { FederatedSearchResponse, ResearchSourcesApi } from "./research-sources-api.ts";

export type DirectorySearch = NonNullable<ResearchSourcesApi["federatedSearch"]>;
export type DynamicSearchTarget = {
  sourceKey: string;
  scope: "dynamic_shared_source";
  address: string;
  description?: string;
  authModel?: "free" | "institutional_or_key";
};
export type AnyDirectorySearchTarget = HandbookSearchTarget | DynamicSearchTarget;
const JacarPages=lazy(()=>import("./database-directory-jacar.tsx"));
const journalCoverage = ["在该刊已登记 DOI 的论文题名中检索。出版者的原文访问与利用条件见各篇论文。","Search titles of articles deposited for this journal with Crossref. Each DOI links to the publisher’s access and reuse terms."] as const;
const coverage = {
  hkust_cgedq_dataverse:["查询清代《缙绅录》公开版数据集的题录和版本。官员姓名及履历在原库数据文件中。","Search the CGED-Q Jinshenlu public dataset description and edition. Individual officials are recorded in the original data files."],
  harvard_dataverse_chgis:["查询哈佛与复旦 CHGIS 第六版数据集题录，包括 1820 年、1911 年图层及其编码版本。","Search Harvard–Fudan CHGIS version 6 datasets, including the 1820 and 1911 layers and their encoding editions."],
  crossref_dsh:journalCoverage, crossref_dhq:journalCoverage, crossref_dscn:journalCoverage,
  us_frus_documents:["按英文主题、卷号或章节编号检索国务院公布的卷目。结果可打开该编及其首末件外交文件。","Search the Office of the Historian’s English headings by topic, volume or section ID. Open the section and the first or last document it lists."],
  uwm_agsl_asia:["检索美国地理学会图书馆亚洲与中东照片的题名、地点及其他书目字段。日期指拍摄时间。","Search the AGSL Asia and Middle East photograph collection by title, place or other metadata. Dates refer to the photograph."],
  nich_emuseum:["按日文关键词检索 e国宝馆藏。点选作品可核对馆藏号，并在馆方阅览原件。","Search e-Museum’s Japanese catalogue by keyword. Select a work to check its accession number and view the original at the museum."],
  nccu_luo_papers:["检索政大特藏的罗家伦文稿。结果列馆藏号和发表日期。输入 text: 加词语可限定检索馆方已录入的定稿正文。影像依单件开放情况阅览。","Search the Luo Jialun papers in NCCU Digital Collections. Use text: before a phrase to search indexed final transcriptions. Records give the accession number, publication date and item-specific image access."],
  nccu_republican_clips:["检索政大收藏的民国报刊剪报。结果保留刊载日期与报纸名，影像开放状况以单件记录为准。","Search NCCU’s pre-1949 press clippings. Results identify the newspaper, publication date and the item’s online image access."],
  dila_buddhist_authorities:["查法鼓人名规范中的正名、异名，或按正名、异名或编号精确查询法鼓开放地名规范档。结果保留同名异人及不同时期的地点。","Search canonical and alternative names in the DILA person authority database or look up an exact name or ID in its open place dataset. People and places with separate IDs remain distinct."],
  naoj_rare_books:["按题名、书号或馆藏号检索日本国立天文台图书室交给国文学研究资料馆的 399 件数字古籍。可按馆方数字页序核对版本。","Search the Observatory Library’s 399 digitized books at NIJL by title, shelfmark or catalogue ID. Select a copy to check its edition and digital page."],
  keio_chinese_classics:["按题名、著者、版本或书号检索三田媒体中心发布的汉籍专题数据集。分册各有书号，点击题名可到馆方阅览。","Search the Mita Media Center’s published Chinese Classics dataset by title, author, edition or shelfmark. Each volume has its own identifier and library viewer."],
  bsb_east_asia:["按题名筛查巴伐利亚州立图书馆返回的前 40 条书目，只列东亚数字馆已收录的藏本。也可直接输入 BSB 数字号查分册。选中藏本可核对数字页序与权利。","Search the first 40 BSB title records for copies listed in the East Asia collection, or enter a digital BSB identifier for a volume. Select a copy to check its digital pages, shelfmark and rights."],
  columbia_linglong:["按年份或期号检索哥大《玲珑》卷期目录，如 1931、253、253A。点击期号可到 Internet Archive 查该册扫描。","Search the Columbia issue index by year or number, e.g. 1931, 253 or 253A. Each listed issue links to its scan at the Internet Archive."],
  heidelberg_womag:["输入刊名和年份，可加期号，例如「女子世界 1904 1」「玲瓏 1936 253」。专题另收《婦女時報》《婦女雜誌》。馆方卷期目录包含缺页和缺刊记录。","Enter the journal and year, optionally followed by an issue number, e.g. Linglong 1936 253. Journals include Nüzi Shijie, Funü Shibao, Funü Zazhi and Linglong. The issue index includes missing copies."],
  kanripo_classics:["按书名、责任者、版本或 KR 编号查汉籍库公开书目。点击题名可核对项目目录原条；已核对的卷一另附文本链接。","Search the published Kanseki catalogue by title, contributor, edition or KR number. Titles open the original catalogue entry. Verified first-juan texts have a separate link."],
  ihp_juyan_slips:["按简号（如 57.1）、遗址或关键词查史语所居延汉简目录。原站可查不同摄影版本和释文。","Search IHP Juyan wooden slips by shelfmark (e.g. 57.1), site or keyword. Open the holding for photographic versions and transcription."],
  ihp_juyan_union_characters:["输入一个汉字，检索统合平台中史语所居延汉简分库的字例，按简号合并原馆第一页的字例。","Enter one Chinese character to search the IHP Juyan collection within the historical character portal. The first results page is grouped by shelfmark."],
  macau_ancient_deeds:["按人名、地名或契类查澳大古契约文书；进馆方记录核对实物号、尺寸及图像。","Search the University of Macau’s historical deeds by party, place or document type. Check the record for the physical identifier and image."],
  macau_china_books:["查澳大《早期中国研究选辑》的西文书目。出版地、版本和原书入口见馆方记录。","Search Books on China Online at the University of Macau. Check the bibliographic record for the imprint and access to the book."],
  macau_rare_books:["查澳大数字资源平台的古籍特藏书目，包括中文线装书、早期西文书和签名本。核对卷数、版次后再引用。","Search the Rare Book Collection on the University of Macau’s Digital Resources Hub, including Chinese thread-bound books, early Western books and signed editions."],
  macau_republican_books:["查澳大《粤港澳民国时期图书》，同题异版依馆方书目号和出版说明区分。","Search the University of Macau’s Guangdong, Hong Kong and Macao Republican-era collection. Catalogue identifiers and imprints distinguish editions."],
  uk_hansard_historic:["按英文议题检索 1803–2010 年两院议事录，早期题名索引有缺录。可打开议会转录本；部分已核条目附卷栏。","Search indexed Commons and Lords debate headings, 1803–2010. Early headings can be missing. Open the parliamentary transcript and check the volume and columns where given."],
  tna_co129_hong_kong:["查《中国与现代世界》香港专题所用的 CO 129 原藏函件目录，1841–1951 年。时期、卷号与题名由英国国家档案馆著录。","Search the Kew catalogue for the Hong Kong correspondence in China and the Modern World, CO 129, 1841–1951."],
  tna_co873_weihaiwei:["查《殖民地档案·亚洲》第一部分所收威海卫行政长官档 CO 873，1899–1930 年。可按 land、Convention 等词查档案目录。","Search the Wei-Hai-Wei commissioner’s files in State Papers Online Colonial, Asia Part I, CO 873, 1899–1930."],
  tna_fo228_china:["查英国国家档案馆 FO 228 驻华使领馆函件的馆藏目录，限 1830–1939 年。可按上海等地名的英文拼写检索。","Search The National Archives’ FO 228 China consular correspondence, 1830–1939, by place or subject."],
  tna_cab24_papers:["查英国国家档案馆 CAB 24 系列在 1915–1939 年的内阁备忘录目录，可按 China 等主题检索。","Search The National Archives’ CAB 24 cabinet memoranda, 1915–1939, by subject or title."],
  bnf_pelliot_chinois:["查法藏敦煌伯希和汉文写本的馆藏号与法方目录题名，可输入 P.2692 或繁体题名。","Search the French library’s catalogue titles and shelfmarks of the Pelliot Chinese manuscripts from Dunhuang, such as P.2692."],
  kyoto_toho_books:["查京都大学人文科学研究所东方学图书馆 714 部汉籍的题名、版本、撰者及卷次；683 部著录有图像。","Search the 714 works in the Kyoto Institute’s Tōhō library by title, edition, author or volume. The catalogue lists images for 683 works."],
  kyoto_toho_union_subset:["查东方学图书馆明确链接全国汉籍目录的 164 部藏本。全国其他馆藏请赴原站查询。","Search the 164 Tōhō holdings explicitly linked to Japan’s National Kanseki catalogue. Use the national catalogue for other collections."],
  cuhk_land_deeds:["按题名、年代、档号查港中文土地契约文书的系列和档夹。每条保留馆方档案层级。","Search the CUHK land deeds finding aid by title, date or component identifier. Each result retains its archival level."],
  cuhk_cuba_letters:["查古巴华侨档案中的雷炳勳书信文件。输入年份、题名或档号，定位系列或档夹。","Search the Luis Peng Fan papers within the Chinese in Cuba Archive by date, title or component identifier to locate a series or file."],
  jacar_finding_aids:["查日本外务省已交付亚历的两份战后清册，以及馆方秋山好古展所列档案。可按日文题名、分类号或亚历参考号查询；馆方选页保留原档影像序号。","Search the Foreign Ministry’s two published postwar lists and the records cited in JACAR’s Akiyama Yoshifuru exhibition by Japanese title, file classification or JACAR reference. Exhibition scans retain their original image numbers."],
  jacar_diplomatic_archives:["查外务省外交史料馆交付亚历并公布的战后外交记录及条约书清册。可按日文题名、分类号或 B 开头的参考号查询。","Search the Diplomatic Archives’ published JACAR lists of postwar diplomatic records and treaties by Japanese title, classification or B reference code."],
  hkul_journal_titles:["按刊名或主办机构查港大期刊名录；卷期和篇名请在馆方刊物页核对。","Search the HKUL journal-title list by title or issuing body. Check issues and articles on the library’s journal page."],
  hkul_merchant_collections:["查港大列出的商号、家族或社团子专藏名称。打开子专藏可进一步查单件账簿或档案。","Search the merchant, family and association subcollections listed by HKUL. Open a subcollection for individual account books and archives."],
  hkul_government_series:["按政府出版系列名称或题名所列年代查目录。单份报告及影像请在馆方系列页核对。","Search government publication series by title or its stated dates. Check individual reports and images on the library’s series page."],
  japan_imperial_classics:["按题名、撰者或刊年查书陵部汉籍。简目合载题名与版本；打开藏本可核对缺卷、函架番号及已公开的影像。","Search the Imperial Library’s Chinese catalogue by title, creator or imprint. Select a copy to check surviving volumes, shelfmark and available images."],
  toyo_bunko_kanseki:["按书名、著者或九位书目编号查日本东洋文库的汉籍藏本。请用请求号、刊本和注者区分同题版本。","Search Toyo Bunko’s Chinese classical books by title, creator or nine-digit catalogue ID. Distinguish copies by shelfmark, edition and commentator."],
  berlin_sinica:["可离线查柏林国家图书馆 Sinica 的 2,321 笔书目。输入原题、馆方转写、出版地或 PPN。影像由馆方提供，各件分别注明使用条件。","Search 2,321 Berlin Sinica catalogue records offline by original title, catalogue transliteration, place or PPN. Images are held by the library under each copy’s terms."],
  ncl_stone_rubbings:["离线检索国图开放书目（2025-03-18，6,498 笔），可输入题名、书号或出土地。版本栏保留馆方纪年。","Search 6,498 National Central Library catalogue records offline (18 March 2025) by title, shelfmark or findspot. The edition statement preserves the library’s dating."],
  taipei_palace_open_data:["查台北故宫开放资料中的书画、器物与织品。选择藏品可核对文物编号、馆方纪年和已著录的作者款识。","Search paintings, calligraphy, antiquities and textiles in the museum’s Open Data collection. Select an object for its inventory number, catalogue dating and recorded artist inscription."],
  kyoto_chinese_rare_books:["查京都大学数码原件可核对的汉籍。每次核对 NDL 返回的前八条题名候选，保留有四部著录或明确标为 1912 年以前中文本的条目。","Find Chinese books with a Kyoto archive record. The first eight NDL title candidates are checked for a Chinese four-part catalogue class or a Chinese-language edition dated before 1912."],
  codh_north_china_railway:["查华北交通株式会社战时宣传照片的馆方原题、车站与拍摄日期。选中照片可核对摄影者、馆方题签和原始黑白影像。","Search original catalogue captions, stations and dates in the North China Railway wartime publicity photographs. Select a photograph to check its photographer and the original black-and-white image."],
  heidelberg_ecpo_periodicals:["按馆方所录繁体刊名、拼音、英译名或 Bib 编号查海德堡 ECPO 的期刊和报纸。点刊名到原馆选择年份和期号，查看已公开的页图。","Search ECPO periodicals and newspapers by Chinese title, catalogue romanization, English title or Bib number. Open a title to select a year and issue and view available scans at Heidelberg."],
  berkeley_chinese_rare_books:["查伯克利东亚图书馆中文善本的原题名或罗马字题名。书目保留版次和卷册，可打开馆方提供的原件。","Search Berkeley East Asian Library’s Chinese rare books by original or romanized title. Records identify editions and link to digitized parts."],
  berkeley_chinese_rubbings:["查伯克利中国拓片的中文或罗马字题名。可按馆藏号区分同铭异拓，核对原刻年代、行款和尺寸。","Search Berkeley Chinese Rubbings by original or romanized title. Compare copies by shelfmark, inscription date, layout and measurements."],
  jp_naj_cabinet_books:["在日本国立公文书馆内阁文库「漢書」部内查整部典籍。按馆藏请求号区分同题藏本，打开馆方记录可查刊本、旧藏和分册影像。","Search edition-level records in the National Archives of Japan Cabinet Library’s Chinese Books. Reference codes distinguish copies. Open an archive record for volumes, edition and former ownership."],
  jp_kobe_wang:["查神户大学王敬祥关系文书的题名、人物和馆方著录。可到馆方阅览影像并核对该件的转载条件。","Search the Wang Jingxiang Papers at Kobe University by catalogue keyword. Open a record to view images and check permission for reuse."],
  jp_kobe_newspapers:["查神户大学新闻剪报的题名、报刊和刊期。页码属于剪报册。影像转载条件见馆方书目。","Search Kobe University's newspaper clippings by catalogue keyword. Page references identify the clipping volume. Check the item for image reuse conditions."],
  jp_kansai_east_asia:["查关西大学东亚数字档案的书目与分卷，点题名阅览该本。影像权利按件标示。","Search catalogue records and volumes in Kansai University’s East Asia Digital Archive. Open the holding library's record to read the selected copy."],
  jp_kansai_archive:["查关西大学 KU-ORCAS 总入口收录的各项目书目，包括大阪画坛。馆方逐件标示年代、形制和影像权利。","Search catalogue records across KU-ORCAS projects, including the Osaka painting collection. Check each library record for dates, format and image rights."],
  bodleian_chinese:["在牛津博德利图书馆的中国地图、手稿和印刷书籍馆藏内查书目短语。选中版本后，可按馆方编号查看影像及逐件权利说明。","Search catalogue phrases in Digital Bodleian’s Chinese Maps, Manuscripts and Printed Books. Select a copy to check its edition, image sequence and rights."],
  princeton_chinese_books:["按短语查普林斯顿东亚馆展陈中标为 Chinese Rare Books Project 的中文图书。选中书目可核对刊刻、修补和影像权利。","Search a phrase in Chinese-language books from the East Asian Library exhibit’s Chinese Rare Books Project. Select a record to check its edition, rights and digitized volumes."],
  harvard_collectanea:["按题名查哈佛燕京中文善本数字化项目的丛书子集（Collectanea）。在 HOLLIS 逐件核对版本和影像开放条件。","Search titles in the Collectanea subset of Harvard-Yenching Chinese Rare Books. Open HOLLIS to check the edition and access for each copy."],
  harvard_rubbings:["按题名查哈佛燕京中文拓片数字化项目，馆方著录可含碑刻年代及拓本说明。影像取用条件见 HOLLIS。","Search titles in the Harvard-Yenching Chinese Rubbings digitization project. Catalogue notes may distinguish an inscription's date from a later impression. Check image access in HOLLIS."],
  harvard_republic:["按题名查哈佛燕京民国时期（1911–1949）数字化项目的书目，题名链接打开该书的 HOLLIS 记录。","Search titles in the Harvard-Yenching Chinese Republican Period (1911–1949) digitization project. Open each title in HOLLIS to check access."],
  ctext_title:["按题名检索中国哲学书电子化计划（CTP）目录。点「查看版本」核对馆方著录，题名链接供前往原站阅读。", "Search Chinese Text Project titles. Use View edition to check the catalogue record or open a linked title to read at CTP."],
  archive:["全站馆藏条目。可查题名、作者、年代和馆方条目页。","Search item metadata across Internet Archive. Results include available titles, creators, dates and item links."],
  ndl_open_metadata:["按题名检索日本国立国会图书馆数字馆的开放书目。题录由 NDL Search API 提供，原件阅览条件由馆方逐件标示。", "Search titles in the open bibliographic metadata of the National Diet Library Digital Collections via NDL Search API. The library reports original access separately for each copy."],
  archive_books:["Books 子集合。按输入短语检索书目，题名链接打开馆方条目。","Search bibliographic records in the Books collection by phrase. Titles link to Archive item pages."],
  wikisource:["检索中文维基文库作品页，显示页面题名和文库链接。打开原页可读转录文本、核对版本。","Search Chinese Wikisource work pages. Open a title to read the transcription and check its edition."],
  cbeta_catalog:["按佛典题名或经号（如 T0251）检索 CBETA 经目，显示译者及册卷。打开题名可在 CBETA Online 阅读。","Search CBETA bibliographic records by scripture title or work ID (e.g. T0251). Open a title to read the text on CBETA Online."],
} as const;

function officialUrl(raw:string|null,target:AnyDirectorySearchTarget,nativeId:string) {
  if (target.scope === "dynamic_shared_source") {
    if (!raw) return null;
    try {
      const url = new URL(raw);
      return url.protocol === "https:" && !url.username && !url.password && !url.port ? url.href : null;
    } catch { return null; }
  }
  const publicLink=publicCatalogueLink(target.scope,nativeId,raw);
  if (publicLink!==undefined) return publicLink;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol!=="https:" || url.username || url.password || url.port) return null;
    if (journalIssn(target.scope)) return raw === journalDoiUrl(nativeId) ? raw : null;
    if (target.scope===frusKey) return raw===frusSection(nativeId)?raw:null;
    const copy = collectionLinks(target.sourceKey, nativeId);
    if (copy !== undefined) return raw === copy?.record ? raw : null;
    if (target.scope===dilaKey) return raw===dilaRecord(nativeId)?raw:null;
    if (target.scope===emuseumKey) return raw===emuseumRecord(nativeId)?raw:null;
    if (target.scope===keioKey) return raw===keioCopy(nativeId)?.record?raw:null;
    if (target.scope===linglongKey) return raw===columbiaIssue(nativeId)?raw:null;
    if (target.scope===womagKey) return raw===womagIssue(nativeId)?raw:null;
    if (target.scope===kanripoKey) return isKanripoRecord(raw,nativeId) ? raw : null;
    if (target.scope===juyanKey || target.scope===juyanCharacterScope) return raw===juyanRecord(nativeId) ? raw : null;
    if (isMacauKey(target.scope)) return raw===macauRecord(target.scope,nativeId) ? raw : null;
    if (target.scope===hansardKey) {
      const [,house,date]=url.pathname.split("/");
      return raw===historicEdition(nativeId)?.url || raw===hansardWebLink(nativeId,house,date??"") ? raw : null;
    }
    if (isDiscoveryKey(target.scope)) return raw===discoveryRecord(nativeId) ? raw : null;
    if (target.scope === bnfPelliotKey) return raw===pelliotRecord(nativeId) ? raw : null;
    if (target.scope === imperialClassicsKey) return raw === imperialCopy(nativeId)?.url ? raw : null;
    if (target.scope === toyoKansekiKey) return raw === toyoRecordUrl(nativeId) ? raw : null;
    if (target.scope === jacarKey || target.scope === jacarMofaScope) return raw===jacarRecord(nativeId) && (target.scope!==jacarMofaScope || nativeId.startsWith("B")) ? raw : null;
    if (target.scope === berlinSinicaKey) return raw === berlinCopy(nativeId)?.record ? raw : null;
    if (target.scope === nclRubbingsKey) return raw === nclVerifiedCopy(nativeId)?.record ? raw : null;
    if (target.scope === taipeiPalaceKey) return raw === palaceObject(nativeId)?.record ? raw : null;
    if (target.scope === kyotoBooksKey) return raw === kyotoBookLinks(nativeId)?.record ? raw : null;
    if (target.scope === "codh_north_china_railway") return raw === railwayPhotoLinks(nativeId)?.record ? raw : null;
    if (target.scope === "heidelberg_ecpo_periodicals") return raw === ecpoPublicationUrl(nativeId) ? raw : null;
    if (target.scope===tohoBooksKey || target.scope===tohoUnionScope) {
      const copy=tohoIdentity(nativeId);
      return copy && (target.scope!==tohoUnionScope || copy.union) && raw===tohoLinks(copy.book)?.viewer ? raw : null;
    }
    if (isCuhkFonds(target.scope)) return raw===cuhkArchiveRecord(nativeId) ? raw : null;
    if (isHkulKey(target.scope)) return raw === hkulRecordUrl(target.scope,nativeId) ? raw : null;
    if (target.scope.startsWith("berkeley_")) return raw === berkeleyRecordUrl(nativeId) ? raw : null;
    if (isJapanSearchScope(target.scope)) return japanSearchLinks(target.scope, nativeId, raw)?.url ?? null;
    if (target.scope === "princeton_chinese_books") return url.hostname==="dpul.princeton.edu" && /^ark:\/88435\/[A-Za-z0-9_-]{5,80}$/u.test(nativeId)
      && url.pathname==="/eastasian/catalog/"+nativeId.slice("ark:/88435/".length) && !url.search && !url.hash ? url.href : null;
    if (target.scope.startsWith("harvard_")) return url.hostname==="id.lib.harvard.edu" && /^99\d{12,20}3941$/u.test(nativeId)
      && url.pathname==="/alma/"+nativeId+"/catalog" && !url.search && !url.hash ? url.href : null;
    if (target.scope === "ctext_title") return nativeId?.startsWith("ctp:") && url.hostname==="api.ctext.org" && url.pathname==="/getlink" && !url.hash
      && url.searchParams.size===2 && url.searchParams.get("urn")===nativeId && url.searchParams.get("redirect")==="1" ? url.href : null;
    if (target.scope === "cbeta_catalog") return url.hostname === "cbetaonline.dila.edu.tw"
      && /^[A-Z]{1,3}[0-9]{3,5}[A-Za-z]?$/u.test(nativeId) && url.pathname === "/zh/" + nativeId && !url.search && !url.hash ? url.href : null;
    if (target.scope === "ndl_open_metadata") return url.hostname === "ndlsearch.ndl.go.jp"
      && /^\/books\/R100000(?:039|002)-I[0-9]{1,18}$/u.test(url.pathname) && !url.search && !url.hash ? url.href : null;
    const valid = target.scope === "wikisource" ? url.hostname==="zh.wikisource.org" : url.hostname==="archive.org" && url.pathname.startsWith("/details/");
    return valid ? url.href : null;
  } catch { return null; }
}

export function DirectoryCatalogSearch({entry,target,search,zh,back}:{entry:DirectoryEntry;target:AnyDirectorySearchTarget;search:DirectorySearch;zh:boolean;back:()=>void}) {
  const t = (cn:string,en:string)=>zh?cn:en;
  const [terms,setTerms] = useState("");
  const [dilaKind,setDilaKind] = useState<"person"|"place">("person");
  const [busy,setBusy] = useState(false);
  const [response,setResponse] = useState<FederatedSearchResponse|null>(null);
  const [previous,setPrevious] = useState<FederatedSearchResponse|null>(null);
  const [error,setError] = useState("");
  const active = useRef<AbortController|null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(()=>{input.current?.focus(); return ()=>{active.current?.abort();};},[]);
  function cancel() {
    active.current?.abort(); active.current=null; setBusy(false);
    input.current?.focus();
  }
  async function submit(query:string) {
    if (active.current || !query.trim()) return;
    setError(""); setResponse(null);
    if(target.scope===womagKey && !womagQuery(query)){setError(t("请输入上述刊名及其出版年份，可加期号。","Enter one of the four journal titles and a publication year, optionally followed by an issue."));return;}
    if(target.scope===juyanCharacterScope && !singleHan(query.trim())) {setError(t("请输入一个汉字。","Enter one Chinese character."));return;}
    const input = target.scope === "dynamic_shared_source"
      ? { query: query.trim().normalize("NFC"), databaseKeys: [target.sourceKey], includeConfiguredSources: "authModel" in target && target.authModel === "institutional_or_key", includePublicWeb: false, maxResultsPerSource: 10 }
      : handbookSearchInput(target,query,10);
    const cbeta = "cbetaSearchMode" in input && input.cbetaSearchMode === "catalog";
    if (input.query.length>300) {setError(t("检索词过长，请缩短后再试。","Shorten your search terms and try again."));return;}
    const request = new AbortController(); active.current=request; setBusy(true);
    try {
      const result = await search(input,request.signal);
      if (request.signal.aborted) return;
      const status = result.sourceStatuses.find(s=>s.key===target.sourceKey)?.status;
      if (status==="ok" || status==="no_results") setResponse(result);
      else if (status==="rate_limited") setError(t("数据库暂时限制请求，请稍后重试。","The database is limiting requests. Try again later."));
      else if (target.scope === "dynamic_shared_source" && (status==="auth_required" || status==="auth_failed")) setError(t("此数据库需要个人或机构授权凭据。请在「研究数据源」中配置您的合法密钥或网关后再试。","This database requires personal or institutional authorization. Configure your credentials in Research Sources and try again."));
      else if (isJapanSearchScope(target.scope) && status==="timeout") setError(t("Japan Search 响应超时，请重新检索。","Japan Search timed out. Please try again."));
      else if (isJapanSearchScope(target.scope) && status==="invalid_response") setError(t("馆方数据未通过馆藏或访问条件核验。","The response could not be verified for this collection."));
      else if (target.scope==="ctext_title" && (status==="auth_required" || status==="auth_failed")) setError(t("CTP 要求授权，请到原站核对。","CTP requires authorization. Please check at the provider."));
      else if (target.scope==="ctext_title" && status==="timeout") setError(t("CTP 未在时限内响应，请稍后重试。","CTP timed out. Please try again later."));
      else if (cbeta && (status==="auth_required" || status==="auth_failed")) setError(t("CBETA 要求有效的 API key。请在研究数据源的 CBETA 账号中选择 Bearer 认证并保存自己的密钥。","CBETA requires a valid API key. In Research Sources, select Bearer authentication for your CBETA account and save your own key."));
      else if (cbeta && status==="timeout") setError(t("CBETA 未在时限内响应，请重新检索。","CBETA timed out. Please try the search again."));
      else setError(t("未能从所选数据库取得结果，请稍后重试。","Could not retrieve results from this database. Please retry."));
    } catch {
      if (!request.signal.aborted) setError(t("未能从所选数据库取得结果，请稍后重试。","Could not retrieve results from this database. Please retry."));
    } finally { if (active.current===request) { active.current=null; setBusy(false); } }
  }
  const records = response?.academicDatabaseResults.filter(record=>record.matchedSources.some(s=>s.key===target.sourceKey)) ?? [];
  return <section className="dbd-body dbd-catalog" aria-label={entry.name}>
    <button type="button" className="button button--quiet" onClick={back}>{t("返回数据库导航","Back to directory")}</button>
    <h3>{entry.name}</h3><p>{((coverage as Record<string, readonly [string, string] | undefined>)[target.scope] ?? openAlexVenueCoverage(target.scope) ?? ["检索该学术数据库已接入的开放书目与公开记录。访问与复用条件见各条原始来源链接。", "Search verified open bibliographic and public scholarly records from this database. Access and reuse terms appear on each source link."])[zh?0:1]}</p>
    {(target.scope===jacarKey || target.scope===jacarMofaScope) && <p><a href={jacarSeriesUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("据日本外务省公开清册整理","Ministry finding aids")}</a> · <a href="https://www.mofa.go.jp/mofaj/annai/legalmatters/index.html" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("清册利用条款","Finding aid reuse terms")}</a> · <a href="https://www.jacar.go.jp/termsofuse.html" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("亚历使用条件","JACAR terms of use")}</a></p>}
    {target.scope===womagKey && <p>{t("图像来源与署名见原刊页面。","Image access and credits are given on the original issue pages.")} <a href={womagHome} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">WoMag · Heidelberg</a></p>}
    {target.scope===emuseumKey && <p><a href={emuseumTerms} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方影像使用条件","Museum image terms")}</a></p>}
    {target.scope===keioKey && <p><a href={keioRights} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("庆应大学数字影像使用条件","Keio University digital image terms")}</a></p>}
    {target.scope===linglongKey && <p><a href={columbiaSite+"/exhibits/show/linglong/collection/reproductions"} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("哥大藏本的阅览与复制条件","Columbia access and reproduction terms")}</a></p>}
    {target.scope===frusKey && <p><a href={frusRepository} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("国务院史料办公室数字版本与开放使用说明","Office of the Historian · digital edition and reuse")}</a></p>}
    {target.scope===kanripoKey && <p><a href={kanripoProject+"/KR-Catalog"} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Kanseki Repository</a> · <a href={kanripoLicence} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">CC BY-SA 4.0</a></p>}
    {(target.scope===juyanKey || target.scope===juyanCharacterScope) && <p>{t("简号和出土信息取自史语所。影像、释文及相关资料通常限署名、非商业性使用和禁止改作。","Shelfmarks and findspots are from the Institute of History and Philology. Images and transcriptions generally require attribution and prohibit commercial use and derivatives.")} <a href={juyanSite+"terms.html"} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("史语所授权说明","IHP terms")}</a></p>}
    {isMacauKey(target.scope) && <p>{t("澳门大学图书馆提供书目。影像阅览和复制条件见各件馆方记录。","Catalogue records from the University of Macau Library. See each holding for image access and reproduction terms.")}</p>}
    {target.scope===hansardKey && <p>{parliamentAttribution} <a href={parliamentLicence} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("英国议会开放许可","Open Parliament Licence")}</a></p>}
    {isDiscoveryKey(target.scope) && <p>{t("英国国家档案馆开放目录，适用英国开放政府许可第三版。原件阅览、复制及第三方权利依各件档案说明。","Contains public sector information licensed under the Open Government Licence v3.0. Check the archive record for access to originals and third-party rights.")} <a href="https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("目录许可","Catalogue licence")}</a></p>}
    {target.scope===bnfPelliotKey && <p>{t("题录取自法国国家图书馆 2026 年 8 月公布的馆藏数据，采用法国国家开放许可。书影的使用条件由出藏机构另订。","Bibliothèque nationale de France catalogue as of August 2026, Licence ouverte de l’État. Image reuse follows the holding institution’s terms.")} <a href={bnfPelliotDataset} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("书目来源","Catalogue source")}</a></p>}
    {(target.scope===tohoBooksKey || target.scope===tohoUnionScope) && <p>{t("据京都大学人文科学研究所《東方学IIIF図書館》整理，采用 CC BY 4.0。IIIF 为试行服务，正式引用请使用馆方阅读页列出的旧址。","Catalogue from Kyoto University Institute for Research in Humanities, Tōhō IIIF Library, CC BY 4.0. The IIIF service is provisional. Cite the legacy address on the library’s record.")} <a href={tohoTrial+"/sitepolicy"} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方条款","Library terms")}</a></p>}
    {isCuhkFonds(target.scope) && <p>{t("香港中文大学图书馆公开档案目录。阅览原件须向馆方申请，出版或复制须依馆方与权利人的许可。","Public finding aids from The Chinese University of Hong Kong Library. Apply to consult originals. Follow the Library’s permissions for publication and copying.")} <a href={cuhkArchiveOrigin+cuhkResourcePath(target.scope)} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("全宗说明与利用条件","Collection guide and terms")}</a></p>}
    {isHkulKey(target.scope) && <p>{t("题录来自香港大学图书馆。教育用途引用请注明来源，商业用途须先获馆方许可。","Catalogue metadata from The University of Hong Kong Libraries. Credit the source for educational use. Commercial use requires prior permission.")} <a href="https://lib.hku.hk/general/copyright.html" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方版权说明","HKUL copyright")}</a></p>}
    {isJapanSearchScope(target.scope) && <p>{target.scope==="jp_naj_cabinet_books" ? t("书目由日本国立公文书馆通过 Japan Search 提供（CC0）。","CC0 catalogue metadata provided by the National Archives of Japan via Japan Search.") : target.scope.startsWith("jp_kobe_") ? t("书目由神户大学附属图书馆通过 Japan Search 提供。","Catalogue metadata provided by Kobe University Library via Japan Search.") : t("书目由关西大学 KU-ORCAS 通过 Japan Search 提供（CC0）。","CC0 catalogue metadata provided by Kansai University KU-ORCAS via Japan Search.")} <a href={"https://jpsearch.go.jp/database/" + japanSearchScopes[target.scope]} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方书目使用条件","Provider metadata terms")}</a></p>}
    {target.scope === "jp_naj_cabinet_books" && <a href="https://www.digital.archives.go.jp/secondary-use?lang=en" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("公文书馆影像二次利用条件","National Archives image reuse conditions")}</a>}
    {target.scope === "codh_north_china_railway" && <p>{t("来源：華北交通アーカイブ作成委員会（DOI 10.20676/00000466）。馆方照片及元数据采用 CC BY 4.0。","Source: North China Railway Archive (The North China Railway Archive Committee), DOI 10.20676/00000466. Photographs and metadata are CC BY 4.0.")} <a href="https://codh.rois.ac.jp/north-china-railway/about/#license" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方署名与许可","Archive credit and license")}</a></p>}
    {target.scope === "heidelberg_ecpo_periodicals" && <p>{t("书目由海德堡大学 ECPO 提供。其公开元数据集采用 CC BY 4.0；技术访问影像清单须联系项目组。","Catalogue supplied by ECPO, Heidelberg University. Its published metadata dataset is CC BY 4.0. Contact the project for technical access to image manifests.")} <a href="https://doi.org/10.11588/data/Z3J0DV" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("元数据集与署名","Dataset and attribution")}</a></p>}
    {target.scope === "ctext_title" && <a href="https://ctext.org/tools/api" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("CTP 查询额度与阅读条件","CTP request limits and access conditions")}</a>}
    {target.scope === "cbeta_catalog" && <a href="https://cbeta.org/copyright" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("CBETA 非营利使用及各底本授权条件","CBETA non-commercial use and edition-specific terms")}</a>}
    {target.scope === imperialClassicsKey && <p>{t("据宫内厅书陵部藏汉籍研究会著录摘编。影像二次利用须向馆方申请。","Adapted from the Research Group on Chinese Classics held in the Japanese Imperial Library. Image reuse requires the library’s permission.")} <a href="https://db2.sido.keio.ac.jp/kanseki/rights" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方使用条件","Library terms of use")}</a></p>}
    {target.scope === toyoKansekiKey && <p><a href="https://kanseki.toyobunko-lab.jp/about" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方著录、阅览与影像使用说明","Catalogue, reading and image use at the library")}</a></p>}
    {target.scope === nclRubbingsKey && <p>國家圖書館 · <a href="https://data.gov.tw/dataset/45798" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("数据集 45798 与书目授权","Dataset 45798 and metadata licence")}</a> · <a href="https://rbook.ncl.edu.tw/NCLSearch/home/info" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("影像使用条件","Image use conditions")}</a></p>}
    {target.scope === kyotoBooksKey && <p>{t("书目由京都大学图书馆机构 KULINE 贵重资料经 NDL Search API 提供。","KULINE Rare Materials metadata provided by the Kyoto University Library Network via NDL Search API.")} <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">CC BY 4.0</a> · <a href="https://rmda.kulib.kyoto-u.ac.jp/reuse" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("原件使用条件","Original image reuse")}</a></p>}
    {target.scope === "ndl_open_metadata" && <a href="https://ndlsearch.ndl.go.jp/help/api/provider" target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("书目使用条件（兼容 CC BY 4.0）","Metadata terms (CC BY 4.0-compatible)")}</a>}
    {target.scope===dilaKey && <p>{t("法鼓文理学院佛学规范资料库，节选并整理元数据。","Selected and reformatted metadata from the Dharma Drum Institute of Liberal Arts.")} <a href={dilaLicence} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">CC BY-SA 3.0</a></p>}
    {previous && <button type="button" className="button button--quiet" onClick={()=>{cancel();setError("");setResponse(previous);setPrevious(null);}}>{t("返回检索结果","Back to results")}</button>}
    <form className="dbd-catalog-form" onSubmit={event=>{event.preventDefault();setPrevious(null);void submit(target.scope===dilaKey && dilaKind==="place" ? "place:"+terms : terms);}}>
      {target.scope===dilaKey && <label>{t("规范类型","Authority type")}<select value={dilaKind} disabled={busy} onChange={event=>{setDilaKind(event.target.value==="place"?"place":"person");setResponse(null);setError("");}}>
        <option value="person">{t("人名","Person")}</option><option value="place">{t("地名","Place")}</option>
      </select></label>}
      <label>{t("检索词","Search terms")}<input type="search" ref={input} value={terms} maxLength={target.scope === "cbeta_catalog" ? 40 : (target.scope === imperialClassicsKey || target.scope===emuseumKey) ? 100 : 300} required readOnly={busy}
        onChange={event=>{setTerms(event.target.value);setError("");setResponse(null);setPrevious(null);}} /></label>
      <button className="button button--primary" disabled={busy || !terms.trim()}>{busy?t("正在检索…","Searching…"):t("检索","Search")}</button>
      {busy && <button className="button" type="button" onClick={cancel}>{t("取消","Cancel")}</button>}
    </form>
    {error && <p role="alert">{error}</p>}
    {response && <p role="status">{records.length ? t(`显示 ${records.length} 条结果`,`Showing ${records.length} results`) : target.scope === kyotoBooksKey ? t("本次题名候选中未核实到带馆方原件的汉籍。","No Chinese book with a Kyoto archive record was verified in these title candidates.") : t("本库没有匹配记录。","No matching records in this database.")}</p>}
    {target.scope===juyanCharacterScope && records.length>0 && <p>{records[0]?.matchedSources.find(source=>source.key===juyanKey)?.originalConditions?.viewing[0]}</p>}
    {records.length>0 && <ol className="dbd-results">{records.map(record=>{
      const source=record.matchedSources.find(s=>s.key===target.sourceKey)!;
      const url=officialUrl(source.url,target,source.nativeId);
      const iiif=source.originalConditions?.iiifManifestUrl;
      const toho=(target.scope===tohoBooksKey || target.scope===tohoUnionScope) && url ? tohoIdentity(source.nativeId) : null;
      const nlcQuery=target.scope===bnfPelliotKey && url ? nlcShelfmarkSearch(record.container) : null;
      const juan = target.scope===kanripoKey && url ? kanripoFirstJuan(source.nativeId) : null;
      const toyoImage = target.scope === toyoKansekiKey && source.originalConditions?.files?.map(file => toyoOriginalUrl(file.url)).find(Boolean);
      return <li key={record.dedupKey}>{url ? <a href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{record.title}</a>:<strong>{record.title}</strong>}
        <div>{[journalIssn(target.scope) || target.scope===frusKey || isContentdmKey(target.scope) || target.scope === dilaKey || target.scope === naojKey || target.scope === bavariaKey || target.scope === imperialClassicsKey || target.scope === toyoKansekiKey || target.scope === kyotoBooksKey || target.scope === "codh_north_china_railway" || target.scope === "heidelberg_ecpo_periodicals" || target.scope === "cbeta_catalog" || target.scope === "ctext_title" || target.scope === "princeton_chinese_books" ? source.nativeId : null,record.creators.join(", "),record.date,record.container].filter(Boolean).join(" · ")}</div>
        {target.scope===frusKey && source.originalConditions?.files?.filter(f=>isFrusDocument(source.nativeId,f.url) && frusSection(f.label)===f.url).map(f=><p key={f.url}><a href={f.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("阅览外交文件","Read diplomatic document")} · {f.label}</a></p>)}
        {(journalIssn(target.scope) || isContentdmKey(target.scope) || target.scope===dilaKey || target.scope===emuseumKey) && source.originalConditions?.viewing.map(field=><p key={field}>{field}</p>)}
        {target.scope===emuseumKey && url && (response?.query !== source.nativeId
          ? <button type="button" className="button button--quiet" onClick={()=>{setPrevious(response);void submit(source.nativeId);}}>{t("核对原件图录","Check original record")}</button>
          : iiif && emuseumManifest(source.nativeId,iiif) && <a href={iiif} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("查阅馆方影像清单","Open museum image manifest")}</a>)}
        {target.scope===keioKey && url && iiif && iiif===keioCopy(source.nativeId)?.manifest && <a href={iiif} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("查看馆方分册影像清单","Open the library volume manifest")}</a>}
        {juan && source.originalConditions?.files?.some(file=>file.url===juan.url) && <a href={juan.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{juan.label}</a>}
        {target.scope === imperialClassicsKey && url && (response?.query !== source.nativeId
          ? <button type="button" className="button button--quiet" onClick={()=>{setPrevious(response);void submit(source.nativeId);}}>{t("核对藏本","Check this copy")}</button>
          : iiif && imperialManifestUrl(source.nativeId,iiif)
            ? <a href={iiif} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方分册 IIIF 清单","Library volume IIIF manifest")}</a>
            : <span>{t("此记录未附可核对的分册清单","No verified volume manifest is listed for this record")}</span>)}
        {target.scope===jacarKey && url && !!source.originalConditions?.files?.length && <Suspense fallback={null}><JacarPages id={source.nativeId} files={source.originalConditions.files} zh={zh}/></Suspense>}
        {target.scope===hansardKey && url && <div><a href={debateJson(source.nativeId)!} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("议会机读议事录","Parliamentary transcript data")}</a></div>}
        {isDiscoveryKey(target.scope) && url && <div><a href={discoveryDescription(source.nativeId)!} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方机读详情及数字化状态","Archive metadata and digitisation status")}</a></div>}
        {nlcQuery && <div><a href={nlcQuery} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("到中国国家图书馆按卷号检索","Search this shelfmark at the National Library of China")}</a></div>}
        {target.scope===bnfPelliotKey && url && source.originalConditions?.files?.map(file=>{
          const ark=file.url.split("/").at(-1) ?? "";
          return file.url===pelliotImage(ark) ? <div key={ark}><a href={file.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方所列书影","Image listed by BnF")} · {ark}</a></div> : null;
        })}
        {toho && <div>{toho.book} {iiif && iiif===tohoLinks(toho.book)?.manifest && <a href={iiif} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方 IIIF 清单","Library IIIF manifest")}</a>} {toho.union && <a href={tohoUnionRecord(toho.union)!} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("全国汉籍原目录","National Kanseki record")}</a>}</div>}
        {target.scope === berlinSinicaKey && <div>{source.originalConditions?.rights.join(" · ")} {url && iiif && iiif === berlinCopy(source.nativeId)?.manifest && <a href={iiif} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("查看馆方影像清单","Open library image manifest")}</a>}</div>}
        {target.scope === nclRubbingsKey && <div>{source.originalConditions?.viewing.join(" ")} <a href={nclRubbingsPortal} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("到国图按书号查询","Search by shelfmark at the library")}</a></div>}
        {target.scope === taipeiPalaceKey && url && <div>
          <div>{source.originalConditions?.rights.join(" · ")}</div>
          {response?.query !== source.nativeId ? <button type="button" className="button button--quiet" onClick={()=>{setPrevious(response);void submit(source.nativeId);}}>{t("核对馆藏著录","Check museum record")}</button> :
            <><div>{t("馆方标示的下载条件为一百万像素图 CC0、六百万像素图 CC BY 4.0。","The museum marks its 1 MP downloads CC0 and 6 MP downloads CC BY 4.0.")}</div>
            {iiif && iiif === palaceObject(source.nativeId)?.manifest && <a href={iiif} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方 IIIF 影像清单","Museum IIIF image manifest")}</a>}</>}
        </div>}
        {target.scope === "codh_north_china_railway" && url && (response?.query !== source.nativeId ?
          <button type="button" className="button button--quiet" onClick={()=>{setPrevious(response);void submit(source.nativeId);}}>{t("核对原始照片","Check original photograph")}</button> :
          iiif === railwayPhotoLinks(source.nativeId)?.manifest && source.originalConditions?.iiifPage?.imageUrl === railwayPhotoLinks(source.nativeId)?.original &&
          <a href={source.originalConditions?.iiifPage?.imageUrl ?? undefined} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("打开馆方黑白原照","Open original black-and-white photograph")}</a>)}
        {url && source.originalConditions?.iiifManifestUrl && <CollectionCopy source={source} search={search} zh={zh} />}
        {target.scope === "princeton_chinese_books" && url && (response?.query !== source.nativeId ?
          <button type="button" className="button button--quiet" onClick={()=>{setPrevious(response);void submit(source.nativeId);}}>{t("查看版本与影像","View edition and images")}</button> :
          <div>{t("馆方权利说明","Rights statement")} · {source.originalConditions?.rights.join(" · ") || t("请在馆方书目页核对","Check the library record")}
            {iiif && /^https:\/\/figgy\.princeton\.edu\/concern\/scanned_resources\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/manifest$/u.test(iiif) &&
              <div><a href={iiif} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方 IIIF 影像清单","Library IIIF image manifest")}</a></div>}
          </div>)}
        {target.scope === "ctext_title" && !url && <span>{t("此条目录未提供可定位的阅读标识。","No reading identifier is available for this catalogue entry.")}</span>}
        {target.scope === "ctext_title" && url && !record.container && (response?.query === source.nativeId
          ? <span>{t("馆方未著录版本。","No edition statement supplied.")}</span> : <CtextEdition urn={source.nativeId} search={search} zh={zh}/>)}
        {target.scope.startsWith("berkeley_") && url && <BerkeleyOriginals id={source.nativeId} conditions={source.originalConditions} zh={zh}/>}
        {isJapanSearchScope(target.scope) && <div>{t("馆方权利说明","Rights statement")} · {source.originalConditions?.rights.join(" · ") || t("请在馆方书目页核对","Check the library record")}
          {iiif && japanSearchLinks(target.scope,source.nativeId,url,iiif)?.manifest && <div><a href={iiif} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方 IIIF 影像清单","Library IIIF image manifest")}</a></div>}
        </div>}
        {target.scope === toyoKansekiKey && url && (source.originalConditions?.viewing.includes("画像あり")
          ? response?.query !== source.nativeId
            ? <button type="button" className="button button--quiet" onClick={()=>{setPrevious(response);void submit(source.nativeId);}}>{t("核对馆方影像","Check the library image record")}</button>
            : toyoImage ? <a href={toyoImage} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("打开东洋文库影像","Open Toyo Bunko images")}</a>
            : <span>{t("本条馆方书目未给出可打开的影像链接","The library record has no supported image link")}</span>
          : source.originalConditions?.viewing.includes("画像なし") && <span>{t("馆方未附影像","No image attached by the library")}</span>)}
        {target.scope === kyotoBooksKey && <div>{source.originalConditions?.rights.join(" · ")}
          {url && iiif && iiif === kyotoBookLinks(source.nativeId)?.manifest && <div><a href={iiif} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t("馆方 IIIF 影像清单","Library IIIF image manifest")}</a></div>}
        </div>}
        {target.scope === "ndl_open_metadata" && <div>{t("原件阅览条件","Original access")} · {[
          ...(source.originalConditions?.viewing ?? []), ...(source.originalConditions?.rights ?? []),
        ].join(" · ") || t("请在馆方书目页核对","Check the library record")}</div>}
      </li>;
    })}</ol>}
  </section>;
}
