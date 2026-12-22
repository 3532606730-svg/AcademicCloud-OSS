/** A holding is an attached scholarly artifact version backed by a file in the same Library. */
const holdingFrom = `FROM libraries
  JOIN scholarly_records ON scholarly_records.owner_domain_id = libraries.owner_domain_id
  JOIN scholarly_artifacts ON scholarly_artifacts.owner_domain_id = scholarly_records.owner_domain_id
    AND scholarly_artifacts.record_id = scholarly_records.id
  JOIN scholarly_artifact_versions ON scholarly_artifact_versions.owner_domain_id = scholarly_artifacts.owner_domain_id
    AND scholarly_artifact_versions.artifact_id = scholarly_artifacts.id
  JOIN files ON files.id = scholarly_artifact_versions.stored_file_id AND files.owner_domain_id = libraries.owner_domain_id`;

export const ACTIVE_LIBRARY_HOLDINGS = holdingFrom + " AND files.state = 'active' AND scholarly_artifacts.attachment_state = 'attached'";
const catalogueMetadata = `LEFT JOIN scholarly_record_metadata ON scholarly_record_metadata.owner_domain_id = scholarly_records.owner_domain_id
  AND scholarly_record_metadata.record_id = scholarly_records.id`;
export const ACTIVE_CATALOGUE_HOLDINGS = ACTIVE_LIBRARY_HOLDINGS + " " + catalogueMetadata;
export const RECYCLED_CATALOGUE_HOLDINGS = holdingFrom + ` AND (
    (files.state = 'deleted' AND scholarly_artifacts.attachment_state = 'attached')
    OR (files.state = 'purging' AND scholarly_artifacts.attachment_state = 'detached')
  ) ` + catalogueMetadata + `
  JOIN recycle_groups ON recycle_groups.id = files.recycle_group_id AND recycle_groups.owner_domain_id = files.owner_domain_id
    AND recycle_groups.root_kind = 'file' AND recycle_groups.root_id = files.id`;
