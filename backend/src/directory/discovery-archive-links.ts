export const discoveryOrigin="https://discovery.nationalarchives.gov.uk";
export const discoverySeries={
  tna_co129_hong_kong:{series:"CO 129",first:1841,last:1951,english:"Hong Kong original correspondence",native:"香港殖民地政府往来函件",seriesId:"C4320"},
  tna_co873_weihaiwei:{series:"CO 873",first:1899,last:1930,english:"Wei-Hai-Wei commissioner’s files",native:"威海卫行政长官档案",seriesId:"C5062"},
  tna_fo228_china:{series:"FO 228",first:1830,last:1939,english:"China consular despatches",native:"英国驻华使领馆往来函件",seriesId:"C7542"},
  tna_cab24_papers:{series:"CAB 24",first:1915,last:1939,english:"Cabinet memoranda",native:"英国内阁备忘录",seriesId:"C3831"},
} as const;
export type DiscoveryKey=keyof typeof discoverySeries;
export function isDiscoveryKey(value:string|undefined):value is DiscoveryKey {return !!value && Object.hasOwn(discoverySeries,value);}
export function discoveryDescription(id:string) {
  return discoveryRecord(id) ? discoveryOrigin+"/API/records/v1/details/"+id : null;
}
export function discoveryRecord(id:string) {
  return /^[CD][1-9]\d{0,9}$/u.test(id) ? discoveryOrigin+"/details/r/"+id : null;
}
