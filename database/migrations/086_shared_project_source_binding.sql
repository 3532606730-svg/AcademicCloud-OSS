-- An existing brief may predate synchronization of its owner's private source links.
ALTER TABLE shared_project_briefs ADD COLUMN project_source_id TEXT REFERENCES research_project_sources(id) ON DELETE RESTRICT;

-- Bind only an unambiguous, authorized association that existed when the material was shared.
-- Count archived duplicates as well: replacing a withdrawn link cannot renew that selection.
WITH matches AS (
  SELECT b.id AS brief,s.id AS link,s.archived_at,s.created_at,b.updated_at,
    MIN(b.updated_at,COALESCE((SELECT MIN(m.granted_at) FROM shared_project_members m WHERE m.shared_id=b.id),b.updated_at)) AS known_date,
    COUNT(*) OVER (PARTITION BY b.id) AS candidates
  FROM shared_project_briefs b
  JOIN accounts a ON a.id=b.owner_account_id AND a.state='active' AND a.archived_at IS NULL
  JOIN library_memberships m ON m.library_id=b.library_id AND m.account_id=a.id
  JOIN libraries l ON l.id=b.library_id
  JOIN files f ON f.id=b.file_id AND f.owner_domain_id=l.owner_domain_id AND f.state='active' AND f.media_type='application/pdf'
  JOIN document_current_sources c ON c.file_id=f.id AND c.source_id=b.source_id
  JOIN document_sources g ON g.file_id=f.id AND g.id=c.source_id AND g.storage_provider=f.storage_provider
    AND g.object_key=f.object_key AND g.size_bytes=f.size_bytes AND g.checksum_algorithm=f.checksum_algorithm AND g.checksum=f.checksum
  JOIN scholarly_artifact_versions v ON v.stored_file_id=f.id AND v.owner_domain_id=l.owner_domain_id
  JOIN scholarly_artifacts h ON h.id=v.artifact_id AND h.owner_domain_id=l.owner_domain_id AND h.attachment_state='attached'
  JOIN research_project_sources s ON s.project_id=b.project_id AND s.account_id=b.owner_account_id
    AND s.kind='library_holding' AND s.library_id=b.library_id AND s.file_id=f.id
    AND (s.source_id=g.id OR (s.source_id=v.id AND NOT EXISTS
      (SELECT 1 FROM document_sources prior WHERE prior.file_id=f.id AND prior.id<>g.id)))
)
UPDATE shared_project_briefs SET project_source_id=(
  SELECT link FROM matches WHERE brief=shared_project_briefs.id AND candidates=1 AND archived_at IS NULL AND created_at<=known_date
);
