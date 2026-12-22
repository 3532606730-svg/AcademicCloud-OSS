import { journalDoiUrl } from "./crossref-journal-links.js";

export const dataverseCollections = {
  hkust_cgedq_dataverse: {origin:"https://dataspace.hkust.edu.hk", subtree:"cmgpdln", dataId:"doi:10.14711/dataset/E9GKRS",
    aliases:["cmgpdln"], repository:"Lee-Campbell Research Group · CGED-Q Jinshenlu Public Release"},
  harvard_dataverse_chgis: {origin:"https://dataverse.harvard.edu", subtree:"chgis_v6", dataId:null,
    aliases:["chgis_v6", "chgis_v6_1820", "chgis_v6_1911", "chgis_v6_time", "chgis_v6_1990"], repository:"Harvard Dataverse · CHGIS V6"},
} as const;

export type DataverseKey = keyof typeof dataverseCollections;
export function isDataverseKey(key: string): key is DataverseKey { return Object.hasOwn(dataverseCollections,key); }
export function datasetDoiLink(key:DataverseKey,id:string) {
  const collection=dataverseCollections[key];
  if (collection.dataId ? id!==collection.dataId : !/^doi:10\.7910\/DVN\/[A-Z0-9]+$/u.test(id)) return null;
  return journalDoiUrl(id.slice(4));
}
export function dataverseCoverage(key:DataverseKey) {
  return key==="hkust_cgedq_dataverse"
    ? "Searches the Jinshenlu public release dataset by its persistent DOI within the Lee-Campbell collection. Personnel rows are in separately accessed data files."
    : "Searches published dataset records in Harvard–Fudan CHGIS V6 and its four verified child collections, including separate 1820 and 1911 encoding editions. Map layers are accessed at the repository.";
}
export function dataverseSearchParams(key: DataverseKey, query: string, rows: string) {
  const c=dataverseCollections[key];
  return {q:query,subtree:c.subtree,type:"dataset",...(c.dataId ? {fq:'dsPersistentId:"'+c.dataId+'"'} : {}),per_page:rows};
}
