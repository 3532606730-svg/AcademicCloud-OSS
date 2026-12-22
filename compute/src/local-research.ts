/** Device-local deterministic research. No Core, database, source reads, model or network dependency. */
import { COLLATION_LIMITS, collateWitness } from "@academiccloud/compute-contracts/collation";
import { CHRONOLOGY_DATASET_NOTE, CHRONOLOGY_DATASET_VERSION, ceToHistorical, ganzhiLookup,
  hijriYearToCeRange, reignToCe } from "@academiccloud/compute-contracts/chronology";
import { LOCAL_RESEARCH_ENGINE_VERSION, LOCAL_RESEARCH_PROTOCOL_VERSION, normalizeLocalResearchRequest,
  type LocalResearchValue } from "@academiccloud/compute-contracts/local-research";
export { LOCAL_RESEARCH_LIMITS } from "@academiccloud/compute-contracts/local-research";

export const LOCAL_RESEARCH_MANIFEST = Object.freeze({
  protocolVersion: LOCAL_RESEARCH_PROTOCOL_VERSION,
  engineVersion: LOCAL_RESEARCH_ENGINE_VERSION,
  chronologyDatasetVersion: CHRONOLOGY_DATASET_VERSION,
  operations: ["chronology", "collation"] as const,
  execution: "device_local" as const,
  network: false,
  persistsInput: false,
  sourceAuthority: false,
});

export function executeLocalResearch(value: unknown): LocalResearchValue {
  const request = normalizeLocalResearchRequest(value);
  if (request.operation === "collation") {
    const { base, witnesses, ignorePunctuation, foldVariants } = request.input;
    const options = { ignorePunctuation, foldVariants };
    return { observation: "textual_witness_collation", baseLabel: base.label, options, limits: COLLATION_LIMITS,
      comparisons: witnesses.map(witness => ({ label: witness.label, ...collateWitness(base.text, witness.text, options) })) };
  }
  const parsed = request.input;
  const result = parsed.mode === "reign_to_ce" ? reignToCe(parsed.reignTitle, parsed.reignYear, parsed.dynasty)
    : parsed.mode === "ce_to_historical" ? ceToHistorical(parsed.ceYear)
      : parsed.mode === "ganzhi_lookup" ? ganzhiLookup(parsed.ganzhi, parsed.startYear, parsed.endYear)
        : { datasetVersion: CHRONOLOGY_DATASET_VERSION, mode: "hijri_to_ce" as const, ...hijriYearToCeRange(parsed.hijriYear) };
  return { observation: "historical_chronology_conversion", datasetVersion: CHRONOLOGY_DATASET_VERSION,
    datasetNote: CHRONOLOGY_DATASET_NOTE, result };
}
