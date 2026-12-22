/** Only original or shared matches may identify a page to an external model. */
export function disclosedPageMatch(hit: {representation?: unknown; sharedRepresentation?: unknown}) {
  const {representation, sharedRepresentation} = hit;
  if (representation === "native_text" || representation === "shared_machine_ocr" || representation === "shared_native_text") return representation;
  return sharedRepresentation === "shared_machine_ocr" || sharedRepresentation === "shared_native_text" ? sharedRepresentation : null;
}
