export function ecpoPublicationUrl(nativeId: string) {
  const number = /^Bib([1-9]\d{0,6})$/u.exec(nativeId)?.[1];
  return number ? "https://ecpo.cats.uni-heidelberg.de/ecpo/publications.php?magid=" + number : null;
}
