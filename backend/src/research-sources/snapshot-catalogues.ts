import { frusKey } from "../directory/frus-links.js";
import { searchFrus } from "./frus.js";
import { dilaKey, dilaQuery } from "../directory/dila-authority-links.js";
import { searchDilaPlaces } from "./dila-authorities.js";
import { naojKey,naojSelection } from "../directory/naoj-rare-books-links.js";
import { searchNaoj } from "./naoj-rare-books.js";
import { kanripoKey } from "../directory/kanripo-links.js";
import { searchKanripo } from "./kanripo.js";
import { berlinSinica, searchBerlinSinica } from "./berlin-sinica.js";
import { jacarCatalog, searchJacarCatalog } from "./jacar-catalog.js";
import { nclRubbings, searchNclRubbings } from "./ncl-rubbings.js";
import { bnfPelliot, searchBnfPelliot } from "./bnf-pelliot.js";
import { tohoBooks, searchTohoBooks } from "./kyoto-toho.js";

/** Both public search and an exactly matched saved source use the same read-only catalogue. */
const catalogues=new Map<string,typeof searchBerlinSinica>([
  [frusKey,searchFrus], [naojKey,searchNaoj], [kanripoKey,searchKanripo], [bnfPelliot.key,searchBnfPelliot], [berlinSinica.key,searchBerlinSinica], [jacarCatalog.key,searchJacarCatalog],
  [nclRubbings.key,searchNclRubbings], [tohoBooks.key,searchTohoBooks],
]);
export function snapshotCatalogue(key:string,query:string) {
  if(key===dilaKey && dilaQuery(query).kind==="place")return searchDilaPlaces;
  if(key===naojKey && naojSelection.test(query))return undefined;
  return catalogues.get(key);
}
