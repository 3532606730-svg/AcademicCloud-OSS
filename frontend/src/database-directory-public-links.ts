import type { HandbookSearchTarget } from "../../backend/src/directory/handbook-search-targets.ts";
import { datasetDoiLink, isDataverseKey } from "../../backend/src/directory/dataverse-collections.ts";
import { journalDoiUrl } from "../../backend/src/directory/crossref-journal-links.ts";

/** Stable provider record links for the shared public connectors. */
export function publicCatalogueLink(scope:HandbookSearchTarget["scope"], nativeId:string, raw:string|null):string|null|undefined {
  if (isDataverseKey(scope)) {
    const link=datasetDoiLink(scope,nativeId);
    return link && raw===link ? link : null;
  }
  if (scope.startsWith("openalex_")) return /^https:\/\/openalex\.org\/W[1-9]\d{0,16}$/u.test(nativeId) ? nativeId : null;
  switch(scope) {
    case "doaj_articles": return /^[a-f0-9]{32}$/iu.test(nativeId) ? "https://doaj.org/article/"+nativeId : null;
    case "cinii_research": return /^https:\/\/cir\.nii\.ac\.jp\/crid\/\d{10,30}$/u.test(nativeId) ? nativeId : null;
    case "hathitrust_bib": return /^hathi:\d{1,15}$/u.test(nativeId) ? "https://catalog.hathitrust.org/Record/"+nativeId.slice(6) : null;
    case "gutendex_books": return /^gutenberg:[1-9]\d{0,8}$/u.test(nativeId) ? "https://www.gutenberg.org/ebooks/"+nativeId.slice(10) : null;
    case "daoinfo_wiki": return /^[1-9]\d{0,12}$/u.test(nativeId) ? "https://zh.daoinfo.org/index.php?curid="+nativeId : null;
    case "shuge_portfolio": return /^shuge:[1-9]\d{0,12}$/u.test(nativeId) ? "https://www.shuge.org/?p="+nativeId.slice(6) : null;
    case "hkpolyu_rare_china": return /^hkpolyu:[a-zA-Z0-9]{5,30}$/u.test(nativeId) ? "https://dc.lib.polyu.edu.hk/concern/generic_works/"+nativeId.slice(8) : null;
    case "eastview_crl_lqrcn": return /^crl-lqrcn:[\w.-]{1,90}$/u.test(nativeId) ? "https://gpa.eastview.com/crl/lqrcn/?a=d&d="+nativeId.slice(10) : null;
    case "zi_tools_glyphs": return /^zitools:\p{Script=Han}$/u.test(nativeId) ? "https://zi.tools/zi/"+encodeURIComponent(nativeId.slice(8)) : null;
    case "jstage_articles": {
      const doi=journalDoiUrl(nativeId);
      if(doi) return doi;
      return raw===nativeId && /^https:\/\/www\.jstage\.jst\.go\.jp\/article\/[\w./-]+$/u.test(nativeId) ? nativeId : null;
    }
    case "jicheng_tcm_classics": {
      const slug=nativeId.slice("jicheng:".length);
      if (!nativeId.startsWith("jicheng:") || !slug || /[/\\?#%\p{Cc}]/u.test(slug) || slug==="." || slug==="..") return null;
      const link="https://jicheng.tw/tcm/book/"+encodeURIComponent(slug)+"/index.html";
      return raw===link ? link : null;
    }
    case "itkc_classics": {
      if(!raw || !/^[\w.-]{2,250}$/u.test(nativeId)) return null;
      try {
        const u=new URL(raw);
        return /^https:\/\/db\.itkc\.or\.kr\/dir\/item\?itemId=[a-zA-Z0-9_]+#dir\/node\?dataId=/.test(raw) &&
          u.hash==="#dir/node?dataId="+nativeId ? raw : null;
      } catch {return null;}
    }
    default: return undefined;
  }
}
