import type { ManuscriptFootnoteSourceLink } from "../contracts/manuscripts.js";
import { contentdmCopy, contentdmImage, isContentdmKey } from "./contentdm-links.js";
import { naojCopy, naojKey } from "./naoj-rare-books-links.js";
import { bavariaImage, bavariaItem, bavariaKey, bavariaManifest } from "./bavarian-east-asia-links.js";

export const bodleian = "bodleian_chinese_collection";

export function collectionLinks(key: string, id: string) {
  if (isContentdmKey(key)) return contentdmCopy(key, id);
  if (key === naojKey) return naojCopy(id);
  if (key === bavariaKey) return { record: bavariaItem(id), manifest: bavariaManifest(id) };
  if (key !== bodleian) return undefined;
  if (!/^bodleian:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id)) return null;
  const uuid = id.slice("bodleian:".length);
  return { record: "https://digital.bodleian.ox.ac.uk/objects/" + uuid + "/",
    manifest: "https://iiif.bodleian.ox.ac.uk/iiif/manifest/" + uuid + ".json" };
}

export function imageAllowed(key: string, id: string, url: string) {
  if (isContentdmKey(key)) return contentdmImage(key, url);
  if (key === bavariaKey) return bavariaImage(id, url);
  return key === bodleian && /^https:\/\/iiif\.bodleian\.ox\.ac\.uk\/iiif\/image\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/full\/800,\/0\/default\.jpg$/u.test(url);
}

export interface CollectionImage {
  key: string;
  nativeId: string;
  number: number;
  count: number;
  label: string;
  imageUrl: string;
}

export function collectionImageLocator(image: CollectionImage): string {
  return [`第 ${image.number} 幅，共 ${image.count} 幅`, image.label.trim()].filter(Boolean).join(" · ");
}

// An evidence-only footnote inherits the source of its card. An explicit reference must agree.
export function matchesImageCitation(link: ManuscriptFootnoteSourceLink, sourceId: string | null, locator: string | null) {
  return !!sourceId && !!locator && (link.projectSourceId ?? sourceId) === sourceId && link.locator === locator &&
    !link.libraryId && !link.fileId && !link.sourceId && link.physicalPage === null;
}

export function matchesCollectionImage(image: CollectionImage, record: string | null, locator?: string | null) {
  if (!image || typeof image !== "object" || Object.keys(image).length !== 6 || typeof image.key !== "string" ||
    typeof image.nativeId !== "string" || typeof image.label !== "string" || typeof image.imageUrl !== "string" ||
    image.key.length > 80 || image.nativeId.length > 128 || image.label.length > 200 || image.imageUrl.length > 600 ||
    /[\u0000-\u001f\u007f]/u.test(image.label)) return false;
  const { key, nativeId, number, count, imageUrl } = image;
  if (!Number.isSafeInteger(number) || number < 1 || !Number.isSafeInteger(count) || count < number) return false;
  const expectedLocator = collectionImageLocator(image);
  return !!record && collectionLinks(key, nativeId)?.record === record && expectedLocator.length <= 200
    && (locator === undefined || locator === expectedLocator)
    && (key === naojKey ? imageUrl === record + "/" + number : imageAllowed(key, nativeId, imageUrl));
}
