/** A file's scholarly version identifies its bytes only while exactly one generation is on record. */
export const DOCUMENT_SOURCE_IDENTITIES = `
  SELECT f.id AS file_id, f.owner_domain_id, s.id AS source_id,
    CASE WHEN NOT EXISTS (
      SELECT 1 FROM document_sources prior WHERE prior.file_id = f.id AND prior.id <> s.id
    ) THEN v.id END AS legacy_version_id
  FROM files f
  JOIN document_current_sources c ON c.file_id = f.id
  JOIN document_sources s ON s.file_id = f.id AND s.id = c.source_id
    AND s.storage_provider = f.storage_provider AND s.object_key = f.object_key
    AND s.size_bytes = f.size_bytes AND s.checksum_algorithm = f.checksum_algorithm AND s.checksum = f.checksum
  LEFT JOIN scholarly_artifact_versions v ON v.stored_file_id = f.id AND v.owner_domain_id = f.owner_domain_id
  WHERE f.state = 'active'`;
