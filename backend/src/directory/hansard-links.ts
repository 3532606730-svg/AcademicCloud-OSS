export const hansardKey = "uk_hansard_historic";
export const hansardApi = "https://hansard-api.parliament.uk";
export const parliamentLicence = "https://www.parliament.uk/site-information/copyright/open-parliament-licence/";
export const parliamentAttribution = "Contains Parliamentary information licensed under the Open Parliament Licence v3.0.";

export function hansardId(value:unknown): value is string {
  return typeof value==="string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
}

export function debateJson(id:string) {
  return hansardId(id) ? hansardApi+"/debates/debate/"+id+".json" : null;
}

export function hansardWebLink(id:string,house:unknown,date:string) {
  if (!hansardId(id) || (house!=="Commons" && house!=="Lords") || !/^\d{4}-\d{2}-\d{2}$/u.test(date) || date<"1803-01-01" || date>"2010-12-31") return null;
  return "https://hansard.parliament.uk/"+house+"/"+date+"/debates/"+id;
}

// The historic edition supplies printed column numbers and its own persistent URLs.
const historicEditions = {
  "ffa5ba22-e9b4-47f9-abe5-dbca80318879":["1904/aug/10/cost-of-tibet-expedition","HC Deb 10 August 1904 vol 140 c12"],
  "c13ab96c-8ada-436b-9007-67c236967ca5":["1904/jul/13/tibet-expedition-belief-of-india-of-cost","HC Deb 13 July 1904 vol 137 cc1466–67"],
  "062f861e-acb2-4d82-9b48-2edd59c7942f":["1904/mar/28/strength-and-cost-of-the-expedition-to","HC Deb 28 March 1904 vol 132 c836"],
} as const;

export function historicEdition(id:string) {
  if (!Object.hasOwn(historicEditions,id)) return null;
  const [path,citation]=historicEditions[id as keyof typeof historicEditions];
  return {url:"https://api.parliament.uk/historic-hansard/commons/"+path,citation};
}
