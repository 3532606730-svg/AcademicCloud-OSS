/** A holding is an attached scholarly artifact version backed by a file in the same Library. */
const holdingFrom = `FROM libraries
  JOIN scholarly_records ON scholarly_records.owner_domain_id = libraries.owner_domain_id
  JOIN scholarly_artifacts ON scholarly_artifacts.owner_domain_id = scholarly_records.owner_domain_id
    AND scholarly_artifacts.record_id = scholarly_records.id
`;
const versions = (join = "JOIN") => `${join} scholarly_artifact_versions ON scholarly_artifact_versions.owner_domain_id = scholarly_artifacts.owner_domain_id
    AND scholarly_artifact_versions.artifact_id = scholarly_artifacts.id
  ${join} files ON files.id = scholarly_artifact_versions.stored_file_id AND files.owner_domain_id = libraries.owner_domain_id`;

const active = " AND files.state = 'active' AND scholarly_artifacts.attachment_state = 'attached'";
export const ACTIVE_LIBRARY_HOLDINGS = holdingFrom + versions() + active;
const catalogueMetadata = `LEFT JOIN scholarly_record_metadata ON scholarly_record_metadata.owner_domain_id = scholarly_records.owner_domain_id
  AND scholarly_record_metadata.record_id = scholarly_records.id`;
export const ACTIVE_CATALOGUE_HOLDINGS = ACTIVE_LIBRARY_HOLDINGS + " " + catalogueMetadata;
// Walk the projection's clustered (domain, record) key once for whole-library
// searches. Looking up each wide projection by record can repeatedly page in
// overflow data. Keep the attachment and file checks in the same snapshot.
export function searchHoldingsFrom(selected: boolean, withDate: boolean): string {
  const holdings = selected
    ? ACTIVE_LIBRARY_HOLDINGS + ` JOIN scholarly_search_projection p
        ON p.record_id = scholarly_records.id AND p.owner_domain_id = libraries.owner_domain_id`
    : `FROM libraries
      CROSS JOIN scholarly_search_projection p ON p.owner_domain_id = libraries.owner_domain_id
      CROSS JOIN scholarly_records ON scholarly_records.id = p.record_id
        AND scholarly_records.owner_domain_id = libraries.owner_domain_id
      CROSS JOIN scholarly_artifacts INDEXED BY scholarly_artifacts_record_index
        ON scholarly_artifacts.owner_domain_id = scholarly_records.owner_domain_id
        AND scholarly_artifacts.record_id = scholarly_records.id
    ` + versions("CROSS JOIN") + active;
  return withDate ? holdings + " " + catalogueMetadata : holdings;
}

// SQLite's CROSS JOIN fixes the outer loops for time-ordered reads. Seek the
// attached artifacts in this domain before looking up their records and files.
export const CHRONOLOGICAL_HOLDINGS = `FROM libraries
  CROSS JOIN scholarly_artifacts ON scholarly_artifacts.owner_domain_id = libraries.owner_domain_id
  CROSS JOIN scholarly_records ON scholarly_records.id = scholarly_artifacts.record_id
    AND scholarly_records.owner_domain_id = scholarly_artifacts.owner_domain_id
` + versions("CROSS JOIN") + active + " " + catalogueMetadata;
export const RECYCLED_CATALOGUE_HOLDINGS = holdingFrom + versions() + ` AND (
    (files.state = 'deleted' AND scholarly_artifacts.attachment_state = 'attached')
    OR (files.state = 'purging' AND scholarly_artifacts.attachment_state = 'detached')
  ) ` + catalogueMetadata + `
  JOIN recycle_groups ON recycle_groups.id = files.recycle_group_id AND recycle_groups.owner_domain_id = files.owner_domain_id
    AND recycle_groups.root_kind = 'file' AND recycle_groups.root_id = files.id`;
