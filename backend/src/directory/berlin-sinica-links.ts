export const berlinSinicaKey = "berlin_sinica";
export const berlinSinicaPortal = "https://digital.staatsbibliothek-berlin.de/suche?category=Sinica";
export const berlinOaiOrigin = "https://oai.sbb.berlin";
export function berlinCopy(id:string) {
  if (!/^PPN[0-9]{7,10}[0-9X]$/u.test(id)) return null;
  return {
    record:"https://digital.staatsbibliothek-berlin.de/werkansicht/?PPN="+id,
    manifest:"https://content.staatsbibliothek-berlin.de/dc/"+id+"/manifest",
  };
}
