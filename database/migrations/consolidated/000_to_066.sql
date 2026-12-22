-- Generated from reviewed migrations 001-066. Do not edit directly.

CREATE TABLE accounts (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  login_name TEXT NOT NULL COLLATE NOCASE UNIQUE
    CHECK (length(login_name) BETWEEN 1 AND 254 AND login_name = trim(login_name)),
  password_hash TEXT NOT NULL
    CHECK (length(password_hash) > 0),
  state TEXT NOT NULL
    CHECK (state IN ('active', 'disabled')),
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL
    CHECK (length(updated_at) > 0)
, role TEXT CHECK (role IN ('owner', 'member')), auth_revision INTEGER NOT NULL DEFAULT 0
  CHECK (auth_revision >= 0), archived_at TEXT
  CHECK (
    archived_at IS NULL
    OR (
      state = 'disabled'
      AND length(archived_at) > 0
      AND archived_at = trim(archived_at)
    )
  )) STRICT;

CREATE TABLE sessions (
  token_digest TEXT PRIMARY KEY
    CHECK (
      length(token_digest) = 64
      AND token_digest = lower(token_digest)
      AND token_digest NOT GLOB '*[^0-9a-f]*'
    ),
  account_id TEXT NOT NULL,
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  expires_at TEXT NOT NULL
    CHECK (length(expires_at) > 0 AND expires_at > created_at),
  revoked_at TEXT,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
) STRICT;

CREATE TABLE invitations (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  token_digest TEXT NOT NULL UNIQUE
    CHECK (
      length(token_digest) = 64
      AND token_digest = lower(token_digest)
      AND token_digest NOT GLOB '*[^0-9a-f]*'
    ),
  created_by_account_id TEXT NOT NULL,
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  expires_at TEXT NOT NULL
    CHECK (length(expires_at) > 0 AND expires_at > created_at),
  consumed_at TEXT,
  consumed_by_account_id TEXT,
  revoked_at TEXT,
  FOREIGN KEY (created_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  FOREIGN KEY (consumed_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CHECK (
    (consumed_at IS NULL AND consumed_by_account_id IS NULL)
    OR (
      consumed_at IS NOT NULL
      AND consumed_by_account_id IS NOT NULL
      AND consumed_at >= created_at
      AND consumed_at <= expires_at
    )
  ),
  CHECK (revoked_at IS NULL OR (revoked_at >= created_at AND consumed_at IS NULL)),
  CHECK (NOT (consumed_at IS NOT NULL AND revoked_at IS NOT NULL))
) STRICT;

CREATE TABLE announcements (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  title TEXT NOT NULL
    CHECK (
      length(title) BETWEEN 1 AND 200
      AND title = trim(title)
      AND instr(title, char(0)) = 0
      AND instr(title, char(10)) = 0
      AND instr(title, char(13)) = 0
    ),
  body TEXT NOT NULL
    CHECK (
      length(body) BETWEEN 1 AND 4000
      AND length(trim(body)) > 0
      AND instr(body, char(0)) = 0
    ),
  severity TEXT NOT NULL
    CHECK (severity IN ('info', 'warning', 'critical')),
  link_url TEXT
    CHECK (
      link_url IS NULL
      OR (
        length(link_url) BETWEEN 9 AND 2048
        AND link_url = trim(link_url)
        AND substr(link_url, 1, 8) = 'https://'
        AND instr(link_url, char(0)) = 0
        AND instr(link_url, char(10)) = 0
        AND instr(link_url, char(13)) = 0
      )
    ),
  is_active INTEGER NOT NULL DEFAULT 0
    CHECK (is_active IN (0, 1)),
  published_at TEXT
    CHECK (
      published_at IS NULL
      OR (
        length(published_at) = 24
        AND published_at GLOB '????-??-??T??:??:??.???Z'
      )
    ),
  expires_at TEXT
    CHECK (
      expires_at IS NULL
      OR (
        length(expires_at) = 24
        AND expires_at GLOB '????-??-??T??:??:??.???Z'
      )
    ),
  created_by_account_id TEXT NOT NULL,
  created_at TEXT NOT NULL
    CHECK (
      length(created_at) = 24
      AND created_at GLOB '????-??-??T??:??:??.???Z'
    ),
  updated_at TEXT NOT NULL
    CHECK (
      length(updated_at) = 24
      AND updated_at GLOB '????-??-??T??:??:??.???Z'
      AND updated_at >= created_at
    ),
  FOREIGN KEY (created_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CHECK (published_at IS NULL OR published_at >= created_at),
  CHECK (is_active = 0 OR published_at IS NOT NULL),
  CHECK (expires_at IS NULL OR expires_at > created_at),
  CHECK (
    is_active = 0
    OR expires_at IS NULL
    OR expires_at > published_at
  )
) STRICT;

CREATE TABLE governance_audit_target_types (
  target_type TEXT PRIMARY KEY
    CHECK (length(target_type) BETWEEN 1 AND 32 AND target_type = trim(target_type))
) STRICT;

CREATE TABLE governance_audit_event_kinds (
  kind TEXT PRIMARY KEY
    CHECK (length(kind) BETWEEN 1 AND 96 AND kind = trim(kind)),
  target_type TEXT,
  FOREIGN KEY (target_type) REFERENCES governance_audit_target_types(target_type) ON DELETE RESTRICT
) STRICT;

CREATE TABLE governance_audit_reason_codes (
  reason TEXT PRIMARY KEY
    CHECK (length(reason) BETWEEN 1 AND 64 AND reason = trim(reason))
) STRICT;

CREATE TABLE governance_audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at TEXT NOT NULL
    CHECK (length(occurred_at) > 0),
  action TEXT NOT NULL,
  outcome TEXT NOT NULL
    CHECK (outcome IN ('succeeded', 'denied', 'failed', 'busy')),
  actor_kind TEXT NOT NULL
    CHECK (actor_kind IN ('account', 'system', 'anonymous')),
  actor_account_id TEXT,
  target_id TEXT
    CHECK (target_id IS NULL OR (length(target_id) BETWEEN 1 AND 128 AND target_id = trim(target_id))),
  reason TEXT,
  FOREIGN KEY (action) REFERENCES governance_audit_event_kinds(kind) ON DELETE RESTRICT,
  FOREIGN KEY (actor_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  FOREIGN KEY (reason) REFERENCES governance_audit_reason_codes(reason) ON DELETE RESTRICT,
  CHECK (
    (actor_kind = 'account' AND actor_account_id IS NOT NULL)
    OR (actor_kind IN ('system', 'anonymous') AND actor_account_id IS NULL)
  ),
  CHECK (
    (outcome = 'succeeded' AND reason IS NULL)
    OR (outcome <> 'succeeded' AND reason IS NOT NULL)
  )
) STRICT;

CREATE TABLE ownership_domains (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 256 AND id = trim(id)),
  kind TEXT NOT NULL
    CHECK (kind IN ('account', 'library')),
  account_id TEXT UNIQUE,
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CHECK (
    (kind = 'account' AND account_id IS NOT NULL AND id = 'account:' || account_id)
    OR (kind = 'library' AND account_id IS NULL)
  )
) STRICT;

CREATE TABLE recycle_groups (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 512 AND id = trim(id)),
  owner_domain_id TEXT NOT NULL,
  created_by_account_id TEXT NOT NULL,
  root_kind TEXT NOT NULL
    CHECK (root_kind IN ('folder', 'file')),
  root_id TEXT NOT NULL
    CHECK (length(root_id) BETWEEN 1 AND 128 AND root_id = trim(root_id)),
  folder_count INTEGER NOT NULL
    CHECK (folder_count >= 0),
  file_count INTEGER NOT NULL
    CHECK (file_count >= 0),
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  UNIQUE (id, owner_domain_id),
  UNIQUE (owner_domain_id, root_kind, root_id),
  FOREIGN KEY (owner_domain_id) REFERENCES ownership_domains(id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CHECK (
    (root_kind = 'folder' AND folder_count >= 1)
    OR (root_kind = 'file' AND folder_count = 0 AND file_count = 1)
  )
) STRICT;

CREATE TABLE folders (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  owner_domain_id TEXT NOT NULL,
  created_by_account_id TEXT NOT NULL,
  parent_id TEXT,
  name TEXT NOT NULL
    CHECK (length(name) BETWEEN 1 AND 255 AND name = trim(name) AND instr(name, char(0)) = 0),
  state TEXT NOT NULL
    CHECK (state IN ('active', 'deleted')),
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL
    CHECK (length(updated_at) > 0),
  deleted_at TEXT,
  recycle_group_id TEXT,
  UNIQUE (id, owner_domain_id),
  FOREIGN KEY (owner_domain_id) REFERENCES ownership_domains(id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  FOREIGN KEY (parent_id, owner_domain_id) REFERENCES folders(id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (recycle_group_id, owner_domain_id)
    REFERENCES recycle_groups(id, owner_domain_id) ON DELETE RESTRICT,
  CHECK (parent_id IS NULL OR parent_id <> id),
  CHECK (
    (state = 'active' AND deleted_at IS NULL)
    OR (state = 'deleted' AND deleted_at IS NOT NULL)
  )
) STRICT;

CREATE TABLE files (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  owner_domain_id TEXT NOT NULL,
  uploaded_by_account_id TEXT NOT NULL,
  folder_id TEXT,
  display_name TEXT NOT NULL
    CHECK (length(display_name) BETWEEN 1 AND 255 AND display_name = trim(display_name) AND instr(display_name, char(0)) = 0),
  storage_provider TEXT NOT NULL
    CHECK (length(storage_provider) BETWEEN 1 AND 64 AND storage_provider = trim(storage_provider)),
  object_key TEXT NOT NULL
    CHECK (length(object_key) BETWEEN 1 AND 1024 AND object_key = trim(object_key)),
  media_type TEXT
    CHECK (media_type IS NULL OR (length(media_type) BETWEEN 1 AND 255 AND media_type = trim(media_type))),
  size_bytes INTEGER
    CHECK (size_bytes IS NULL OR size_bytes >= 0),
  checksum_algorithm TEXT
    CHECK (checksum_algorithm IS NULL OR (length(checksum_algorithm) BETWEEN 1 AND 32 AND checksum_algorithm = trim(checksum_algorithm))),
  checksum TEXT
    CHECK (checksum IS NULL OR (length(checksum) BETWEEN 1 AND 256 AND checksum = trim(checksum))),
  state TEXT NOT NULL
    CHECK (state IN ('pending_upload', 'active', 'deleted', 'purging', 'purged')),
  revision INTEGER NOT NULL DEFAULT 0
    CHECK (revision >= 0),
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL
    CHECK (length(updated_at) > 0),
  activated_at TEXT,
  deleted_at TEXT,
  purged_at TEXT,
  recycle_group_id TEXT,
  UNIQUE (id, owner_domain_id),
  UNIQUE (storage_provider, object_key),
  FOREIGN KEY (owner_domain_id) REFERENCES ownership_domains(id) ON DELETE RESTRICT,
  FOREIGN KEY (uploaded_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  FOREIGN KEY (folder_id, owner_domain_id) REFERENCES folders(id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (recycle_group_id, owner_domain_id)
    REFERENCES recycle_groups(id, owner_domain_id) ON DELETE RESTRICT,
  CHECK (
    (checksum_algorithm IS NULL AND checksum IS NULL)
    OR (checksum_algorithm IS NOT NULL AND checksum IS NOT NULL)
  ),
  CHECK (
    (state = 'pending_upload' AND activated_at IS NULL AND deleted_at IS NULL AND purged_at IS NULL)
    OR (
      state = 'active'
      AND activated_at IS NOT NULL
      AND deleted_at IS NULL
      AND purged_at IS NULL
      AND size_bytes IS NOT NULL
      AND checksum_algorithm IS NOT NULL
      AND checksum IS NOT NULL
    )
    OR (
      state IN ('deleted', 'purging')
      AND activated_at IS NOT NULL
      AND deleted_at IS NOT NULL
      AND purged_at IS NULL
      AND size_bytes IS NOT NULL
      AND checksum_algorithm IS NOT NULL
      AND checksum IS NOT NULL
    )
    OR (
      state = 'purged'
      AND activated_at IS NOT NULL
      AND deleted_at IS NOT NULL
      AND purged_at IS NOT NULL
      AND size_bytes IS NOT NULL
      AND checksum_algorithm IS NOT NULL
      AND checksum IS NOT NULL
    )
  )
) STRICT;

CREATE TABLE favorite_files (
  account_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, file_id),
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE
) STRICT;

CREATE TABLE favorite_folders (
  account_id TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, folder_id),
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE,
  FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE
) STRICT;

CREATE TABLE scholarly_records (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  owner_domain_id TEXT NOT NULL,
  created_by_account_id TEXT NOT NULL,
  label TEXT NOT NULL
    CHECK (length(label) BETWEEN 1 AND 255 AND label = trim(label) AND instr(label, char(0)) = 0),
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL
    CHECK (length(updated_at) > 0),
  UNIQUE (id, owner_domain_id),
  FOREIGN KEY (owner_domain_id) REFERENCES ownership_domains(id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE scholarly_artifacts (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  owner_domain_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  attachment_state TEXT NOT NULL
    CHECK (attachment_state IN ('attached', 'detached')),
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL
    CHECK (length(updated_at) > 0),
  UNIQUE (id, owner_domain_id),
  FOREIGN KEY (owner_domain_id) REFERENCES ownership_domains(id) ON DELETE RESTRICT,
  FOREIGN KEY (record_id, owner_domain_id)
    REFERENCES scholarly_records(id, owner_domain_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE scholarly_artifact_versions (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  owner_domain_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  stored_file_id TEXT NOT NULL,
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL
    CHECK (length(updated_at) > 0),
  UNIQUE (id, owner_domain_id),
  FOREIGN KEY (owner_domain_id) REFERENCES ownership_domains(id) ON DELETE RESTRICT,
  FOREIGN KEY (artifact_id, owner_domain_id)
    REFERENCES scholarly_artifacts(id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (stored_file_id) REFERENCES files(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE libraries (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  owner_domain_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
    CHECK (length(name) BETWEEN 1 AND 255 AND name = trim(name) AND instr(name, char(0)) = 0),
  created_by_account_id TEXT NOT NULL,
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL
    CHECK (length(updated_at) > 0), is_default INTEGER NOT NULL DEFAULT 0
  CHECK (is_default IN (0, 1)),
  FOREIGN KEY (owner_domain_id) REFERENCES ownership_domains(id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE library_memberships (
  library_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  role TEXT NOT NULL
    CHECK (role IN ('manager', 'member')),
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL
    CHECK (length(updated_at) > 0),
  PRIMARY KEY (library_id, account_id),
  FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE RESTRICT,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE library_contributions (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  library_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  contributor_account_id TEXT NOT NULL,
  state TEXT NOT NULL
    CHECK (state IN ('submitted', 'approved', 'rejected', 'withdrawn')),
  revision INTEGER NOT NULL DEFAULT 0
    CHECK (revision >= 0),
  submitted_at TEXT NOT NULL
    CHECK (length(submitted_at) > 0),
  reviewed_at TEXT,
  reviewed_by_account_id TEXT,
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL
    CHECK (length(updated_at) > 0),
  FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE RESTRICT,
  FOREIGN KEY (artifact_id) REFERENCES scholarly_artifacts(id) ON DELETE RESTRICT,
  FOREIGN KEY (contributor_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  FOREIGN KEY (reviewed_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CHECK (
    (state = 'submitted' AND reviewed_at IS NULL AND reviewed_by_account_id IS NULL)
    OR (state IN ('approved', 'rejected', 'withdrawn') AND reviewed_at IS NOT NULL AND reviewed_by_account_id IS NOT NULL)
  )
) STRICT;

CREATE TABLE library_ownership_promotions (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  contribution_id TEXT NOT NULL UNIQUE,
  library_id TEXT NOT NULL,
  reviewed_by_account_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  FOREIGN KEY (contribution_id) REFERENCES library_contributions(id) ON DELETE RESTRICT,
  FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE RESTRICT,
  FOREIGN KEY (reviewed_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE canonical_library_file_backfills (
  file_id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL UNIQUE,
  artifact_id TEXT NOT NULL UNIQUE,
  version_id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE RESTRICT,
  FOREIGN KEY (record_id) REFERENCES scholarly_records(id) ON DELETE RESTRICT,
  FOREIGN KEY (artifact_id) REFERENCES scholarly_artifacts(id) ON DELETE RESTRICT,
  FOREIGN KEY (version_id) REFERENCES scholarly_artifact_versions(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE canonical_library_record_transitions (
  record_id TEXT PRIMARY KEY,
  library_id TEXT NOT NULL,
  source_owner_domain_id TEXT NOT NULL,
  contributor_account_id TEXT NOT NULL,
  transitioned_at TEXT NOT NULL CHECK (length(transitioned_at) > 0),
  FOREIGN KEY (record_id) REFERENCES scholarly_records(id) ON DELETE RESTRICT,
  FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE RESTRICT,
  FOREIGN KEY (source_owner_domain_id) REFERENCES ownership_domains(id) ON DELETE RESTRICT,
  FOREIGN KEY (contributor_account_id) REFERENCES accounts(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE credential_resets (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  token_digest TEXT NOT NULL UNIQUE
    CHECK (length(token_digest) = 64 AND token_digest = lower(token_digest)),
  account_id TEXT NOT NULL,
  issued_by_account_id TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  expires_at TEXT NOT NULL CHECK (length(expires_at) > 0),
  consumed_at TEXT,
  superseded_at TEXT,
  FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  FOREIGN KEY (issued_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CHECK (expires_at > created_at),
  CHECK (consumed_at IS NULL OR superseded_at IS NULL)
) STRICT;

CREATE TABLE scholarly_record_metadata (
  record_id TEXT PRIMARY KEY,
  owner_domain_id TEXT NOT NULL,
  contract_version INTEGER NOT NULL DEFAULT 1
    CHECK (contract_version = 1),
  material_type TEXT NOT NULL
    CHECK (material_type IN ('book', 'article', 'manuscript', 'inscription', 'archival_document')),
  canonical_title TEXT NOT NULL
    CHECK (
      length(canonical_title) BETWEEN 1 AND 512
      AND canonical_title = trim(canonical_title)
      AND instr(canonical_title, char(0)) = 0
      AND instr(canonical_title, char(9)) = 0
      AND instr(canonical_title, char(10)) = 0
      AND instr(canonical_title, char(13)) = 0
    ),
  subtitle TEXT
    CHECK (
      subtitle IS NULL OR (
        length(subtitle) BETWEEN 1 AND 512
        AND subtitle = trim(subtitle)
        AND instr(subtitle, char(0)) = 0
        AND instr(subtitle, char(9)) = 0
        AND instr(subtitle, char(10)) = 0
        AND instr(subtitle, char(13)) = 0
      )
    ),
  date_statement TEXT
    CHECK (
      date_statement IS NULL OR (
        length(date_statement) BETWEEN 1 AND 128
        AND date_statement = trim(date_statement)
        AND instr(date_statement, char(0)) = 0
        AND instr(date_statement, char(9)) = 0
        AND instr(date_statement, char(10)) = 0
        AND instr(date_statement, char(13)) = 0
      )
    ),
  revision INTEGER NOT NULL DEFAULT 1
    CHECK (revision >= 1),
  created_by_account_id TEXT NOT NULL,
  updated_by_account_id TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  UNIQUE (record_id, owner_domain_id),
  FOREIGN KEY (record_id, owner_domain_id)
    REFERENCES scholarly_records(id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (owner_domain_id) REFERENCES ownership_domains(id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  FOREIGN KEY (updated_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE scholarly_record_alternative_titles (
  record_id TEXT NOT NULL,
  owner_domain_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 7),
  title TEXT NOT NULL
    CHECK (
      length(title) BETWEEN 1 AND 512
      AND title = trim(title)
      AND instr(title, char(0)) = 0
      AND instr(title, char(9)) = 0
      AND instr(title, char(10)) = 0
      AND instr(title, char(13)) = 0
    ),
  PRIMARY KEY (record_id, position),
  UNIQUE (record_id, owner_domain_id, title),
  FOREIGN KEY (record_id, owner_domain_id)
    REFERENCES scholarly_record_metadata(record_id, owner_domain_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE scholarly_record_identifiers (
  record_id TEXT NOT NULL,
  owner_domain_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 7),
  scheme TEXT NOT NULL
    CHECK (
      length(scheme) BETWEEN 1 AND 32
      AND scheme = lower(scheme)
      AND scheme NOT GLOB '*[^a-z0-9._-]*'
      AND substr(scheme, 1, 1) GLOB '[a-z]'
    ),
  value TEXT NOT NULL
    CHECK (
      length(value) BETWEEN 1 AND 128
      AND value = trim(value)
      AND instr(value, char(0)) = 0
      AND instr(value, char(9)) = 0
      AND instr(value, char(10)) = 0
      AND instr(value, char(13)) = 0
    ),
  PRIMARY KEY (record_id, position),
  UNIQUE (record_id, owner_domain_id, scheme, value),
  FOREIGN KEY (record_id, owner_domain_id)
    REFERENCES scholarly_record_metadata(record_id, owner_domain_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE scholarly_record_type_fields (
  record_id TEXT NOT NULL,
  owner_domain_id TEXT NOT NULL,
  field_name TEXT NOT NULL
    CHECK (field_name IN (
      'edition_statement', 'volume_statement', 'issue_statement', 'locator',
      'shelfmark', 'support_statement', 'extent_statement', 'script_statement',
      'object_type', 'material_statement', 'dimensions_statement',
      'document_type', 'fonds_or_collection', 'series_statement', 'reference_code'
    )),
  value TEXT NOT NULL
    CHECK (
      length(value) BETWEEN 1 AND 255
      AND value = trim(value)
      AND instr(value, char(0)) = 0
      AND instr(value, char(9)) = 0
      AND instr(value, char(10)) = 0
      AND instr(value, char(13)) = 0
    ),
  PRIMARY KEY (record_id, field_name),
  FOREIGN KEY (record_id, owner_domain_id)
    REFERENCES scholarly_record_metadata(record_id, owner_domain_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE scholarly_authorities (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  owner_domain_id TEXT NOT NULL,
  authority_type TEXT NOT NULL
    CHECK (authority_type IN ('person', 'place', 'language', 'work', 'institution')),
  canonical_label TEXT NOT NULL
    CHECK (
      length(canonical_label) BETWEEN 1 AND 255
      AND canonical_label = trim(canonical_label)
      AND instr(canonical_label, char(0)) = 0
      AND instr(canonical_label, char(9)) = 0
      AND instr(canonical_label, char(10)) = 0
      AND instr(canonical_label, char(13)) = 0
    ),
  revision INTEGER NOT NULL DEFAULT 1
    CHECK (revision >= 1),
  created_by_account_id TEXT NOT NULL,
  updated_by_account_id TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  UNIQUE (id, owner_domain_id),
  UNIQUE (owner_domain_id, authority_type, canonical_label),
  FOREIGN KEY (owner_domain_id) REFERENCES ownership_domains(id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  FOREIGN KEY (updated_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE scholarly_authority_aliases (
  authority_id TEXT NOT NULL,
  owner_domain_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 7),
  alias TEXT NOT NULL
    CHECK (
      length(alias) BETWEEN 1 AND 255
      AND alias = trim(alias)
      AND instr(alias, char(0)) = 0
      AND instr(alias, char(9)) = 0
      AND instr(alias, char(10)) = 0
      AND instr(alias, char(13)) = 0
    ),
  PRIMARY KEY (authority_id, position),
  UNIQUE (authority_id, owner_domain_id, alias),
  FOREIGN KEY (authority_id, owner_domain_id)
    REFERENCES scholarly_authorities(id, owner_domain_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE scholarly_record_authority_links (
  record_id TEXT NOT NULL,
  owner_domain_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 31),
  authority_id TEXT NOT NULL,
  role TEXT NOT NULL
    CHECK (role IN (
      'author', 'editor', 'translator', 'compiler', 'scribe', 'sender',
      'recipient', 'creator', 'contributor', 'publication_place',
      'creation_place', 'discovery_place', 'content_language',
      'original_language', 'container_work', 'series_work', 'source_work',
      'publisher', 'holding_institution', 'issuing_body'
    )),
  PRIMARY KEY (record_id, position),
  UNIQUE (record_id, owner_domain_id, authority_id, role),
  FOREIGN KEY (record_id, owner_domain_id)
    REFERENCES scholarly_record_metadata(record_id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (authority_id, owner_domain_id)
    REFERENCES scholarly_authorities(id, owner_domain_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE scholarly_metadata_suggestion_runs (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  owner_domain_id TEXT NOT NULL,
  library_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN (
      'ready', 'ambiguous', 'no_suggestions', 'ocr_deferred',
      'unsupported', 'stale', 'accepted'
    )),
  ruleset_version TEXT NOT NULL
    CHECK (length(ruleset_version) BETWEEN 1 AND 128 AND ruleset_version = trim(ruleset_version)),
  source_version TEXT NOT NULL
    CHECK (length(source_version) BETWEEN 1 AND 255 AND source_version = trim(source_version)),
  source_file_revision INTEGER NOT NULL CHECK (source_file_revision >= 0),
  source_checksum_algorithm TEXT,
  source_checksum TEXT,
  first_pages INTEGER NOT NULL CHECK (first_pages = 15),
  last_pages INTEGER NOT NULL CHECK (last_pages = 5),
  page_count INTEGER CHECK (page_count IS NULL OR page_count >= 0),
  page_indices TEXT NOT NULL CHECK (length(page_indices) > 0 AND json_valid(page_indices)),
  window_complete INTEGER NOT NULL CHECK (window_complete IN (0, 1)),
  created_by_account_id TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  UNIQUE (id, owner_domain_id),
  FOREIGN KEY (owner_domain_id) REFERENCES ownership_domains(id) ON DELETE RESTRICT,
  FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE RESTRICT,
  FOREIGN KEY (record_id, owner_domain_id)
    REFERENCES scholarly_records(id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE scholarly_metadata_suggestion_candidates (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 192 AND id = trim(id)),
  run_id TEXT NOT NULL,
  owner_domain_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 0 AND position <= 255),
  field_path TEXT NOT NULL
    CHECK (field_path IN ('canonicalTitle', 'subtitle', 'dateStatement', 'identifier', 'typeField', 'authority')),
  type_field_name TEXT,
  authority_type TEXT,
  authority_role TEXT,
  identifier_scheme TEXT,
  value TEXT NOT NULL
    CHECK (
      length(value) BETWEEN 1 AND 512
      AND value = trim(value)
      AND instr(value, char(0)) = 0
      AND instr(value, char(9)) = 0
      AND instr(value, char(10)) = 0
      AND instr(value, char(13)) = 0
    ),
  source_type TEXT NOT NULL
    CHECK (source_type IN (
      'title_page', 'copyright_page', 'cip_page', 'colophon',
      'series_page', 'embedded_pdf_metadata', 'filename'
    )),
  source_page_index INTEGER CHECK (source_page_index IS NULL OR source_page_index >= 1),
  page_class TEXT CHECK (page_class IS NULL OR page_class IN (
    'cover', 'half_title', 'title_page', 'copyright_page', 'cip_page',
    'colophon', 'series_page', 'contents_preface', 'ordinary_body', 'unknown'
  )),
  confidence TEXT NOT NULL CHECK (confidence IN ('high', 'medium', 'low')),
  precedence_rank INTEGER NOT NULL CHECK (precedence_rank >= 0 AND precedence_rank <= 255),
  evidence_excerpt TEXT
    CHECK (
      evidence_excerpt IS NULL OR (
        length(evidence_excerpt) BETWEEN 1 AND 512
        AND evidence_excerpt = trim(evidence_excerpt)
        AND instr(evidence_excerpt, char(0)) = 0
        AND instr(evidence_excerpt, char(9)) = 0
        AND instr(evidence_excerpt, char(10)) = 0
        AND instr(evidence_excerpt, char(13)) = 0
      )
    ),
  ruleset_version TEXT NOT NULL
    CHECK (length(ruleset_version) BETWEEN 1 AND 128 AND ruleset_version = trim(ruleset_version)), evidence_origin TEXT NOT NULL DEFAULT 'legacy_v1'
    CHECK (evidence_origin IN (
      'legacy_v1', 'native_text', 'ocr', 'embedded_pdf_metadata', 'filename'
    )), ocr_engine TEXT
    CHECK (
      ocr_engine IS NULL OR (
        length(ocr_engine) BETWEEN 1 AND 128
        AND ocr_engine = trim(ocr_engine)
        AND instr(ocr_engine, char(0)) = 0
        AND instr(ocr_engine, char(9)) = 0
        AND instr(ocr_engine, char(10)) = 0
        AND instr(ocr_engine, char(13)) = 0
      )
    ), ocr_confidence INTEGER
    CHECK (ocr_confidence IS NULL OR ocr_confidence BETWEEN 0 AND 100),
  CHECK (type_field_name IS NULL OR type_field_name IN (
    'editionStatement', 'volumeStatement', 'issueStatement', 'locator',
    'shelfmark', 'supportStatement', 'extentStatement', 'scriptStatement',
    'objectType', 'materialStatement', 'dimensionsStatement', 'documentType',
    'fondsOrCollection', 'seriesStatement', 'referenceCode'
  )),
  CHECK (authority_type IS NULL OR authority_type IN ('person', 'place', 'language', 'work', 'institution')),
  CHECK (authority_role IS NULL OR authority_role IN (
    'author', 'editor', 'translator', 'compiler', 'scribe', 'sender',
    'recipient', 'creator', 'contributor', 'publication_place',
    'creation_place', 'discovery_place', 'content_language',
    'original_language', 'container_work', 'series_work', 'source_work',
    'publisher', 'holding_institution', 'issuing_body'
  )),
  CHECK (field_path = 'typeField' OR type_field_name IS NULL),
  CHECK (field_path = 'authority' OR (authority_type IS NULL AND authority_role IS NULL)),
  CHECK (field_path = 'identifier' OR identifier_scheme IS NULL),
  UNIQUE (run_id, position),
  UNIQUE (run_id, id),
  FOREIGN KEY (run_id, owner_domain_id)
    REFERENCES scholarly_metadata_suggestion_runs(id, owner_domain_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE multipart_uploads (
  file_id TEXT PRIMARY KEY,
  owner_domain_id TEXT NOT NULL,
  storage_provider TEXT NOT NULL
    CHECK (length(storage_provider) BETWEEN 1 AND 64 AND storage_provider = trim(storage_provider)),
  provider_upload_id TEXT NOT NULL
    CHECK (length(provider_upload_id) BETWEEN 1 AND 512 AND provider_upload_id = trim(provider_upload_id)
      AND instr(provider_upload_id, char(0)) = 0),
  part_size_bytes INTEGER NOT NULL
    CHECK (part_size_bytes BETWEEN 102400 AND 5368709120),
  total_parts INTEGER NOT NULL
    CHECK (total_parts BETWEEN 1 AND 10000),
  state TEXT NOT NULL
    CHECK (state IN ('uploading', 'paused', 'completing', 'abandoning')),
  revision INTEGER NOT NULL DEFAULT 0
    CHECK (revision >= 0),
  created_at TEXT NOT NULL
    CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL
    CHECK (length(updated_at) > 0),
  expires_at TEXT NOT NULL
    CHECK (length(expires_at) > 0),
  UNIQUE (storage_provider, provider_upload_id),
  FOREIGN KEY (file_id, owner_domain_id)
    REFERENCES files(id, owner_domain_id) ON DELETE CASCADE,
  CHECK (updated_at >= created_at),
  CHECK (expires_at > created_at)
) STRICT;

CREATE TABLE derived_compute_jobs (
  id TEXT PRIMARY KEY
    CHECK (length(id) BETWEEN 1 AND 128 AND id NOT GLOB '*[^A-Za-z0-9_-]*'),
  kind TEXT NOT NULL
    CHECK (kind IN ('metadata_suggestion')),
  scope_id TEXT NOT NULL
    CHECK (length(scope_id) BETWEEN 1 AND 128),
  resource_id TEXT NOT NULL
    CHECK (length(resource_id) BETWEEN 1 AND 128),
  input_version TEXT NOT NULL
    CHECK (length(input_version) BETWEEN 1 AND 128),
  idempotency_key TEXT NOT NULL UNIQUE
    CHECK (length(idempotency_key) BETWEEN 32 AND 128),
  state TEXT NOT NULL
    CHECK (state IN ('queued', 'running', 'succeeded', 'failed')),
  progress INTEGER NOT NULL DEFAULT 0
    CHECK (progress BETWEEN 0 AND 100),
  attempts INTEGER NOT NULL DEFAULT 0
    CHECK (attempts BETWEEN 0 AND 100),
  active_attempt_id TEXT
    CHECK (active_attempt_id IS NULL OR (length(active_attempt_id) BETWEEN 1 AND 128 AND active_attempt_id NOT GLOB '*[^A-Za-z0-9_-]*')),
  provider TEXT
    CHECK (provider IS NULL OR length(provider) BETWEEN 1 AND 64),
  provider_job_id TEXT
    CHECK (provider_job_id IS NULL OR length(provider_job_id) BETWEEN 1 AND 256),
  capability_token_hash TEXT
    CHECK (capability_token_hash IS NULL OR length(capability_token_hash) = 64),
  capability_expires_at TEXT,
  result_ref TEXT
    CHECK (result_ref IS NULL OR length(result_ref) BETWEEN 1 AND 128),
  result_digest TEXT
    CHECK (result_digest IS NULL OR length(result_digest) = 64),
  error_code TEXT
    CHECK (error_code IS NULL OR error_code IN (
      'compute_dispatch_failed',
      'compute_source_stale',
      'compute_source_unavailable',
      'compute_timeout',
      'compute_limit_exceeded',
      'compute_invalid_pdf',
      'compute_unsupported',
      'compute_ocr_unavailable',
      'compute_invalid_result',
      'compute_authorization_changed',
      'compute_internal_error'
    )),
  created_by_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  deadline_at TEXT NOT NULL, queue_priority INTEGER NOT NULL DEFAULT 10
    CHECK (queue_priority IN (10, 100)), origin TEXT NOT NULL DEFAULT 'interactive'
    CHECK (origin IN ('admission', 'interactive', 'backfill')), compute_worker_id TEXT
    CHECK (
      compute_worker_id IS NULL
      OR (
        length(compute_worker_id) BETWEEN 1 AND 128
        AND compute_worker_id NOT GLOB '*[^A-Za-z0-9_.-]*'
      )
    ), lease_expires_at TEXT, last_heartbeat_at TEXT,
  CHECK (
    (state = 'queued' AND progress BETWEEN 0 AND 99 AND finished_at IS NULL AND error_code IS NULL)
    OR (state = 'running' AND progress BETWEEN 0 AND 99 AND started_at IS NOT NULL AND finished_at IS NULL AND error_code IS NULL)
    OR (state = 'succeeded' AND progress = 100 AND started_at IS NOT NULL AND finished_at IS NOT NULL AND error_code IS NULL AND result_ref IS NOT NULL AND result_digest IS NOT NULL)
    OR (state = 'failed' AND progress BETWEEN 0 AND 99 AND finished_at IS NOT NULL AND error_code IS NOT NULL)
  )
);

CREATE TABLE scholarly_bibliographic_profiles (
  record_id TEXT PRIMARY KEY,
  owner_domain_id TEXT NOT NULL,
  contract_version INTEGER NOT NULL DEFAULT 1 CHECK (contract_version = 1),
  material_class TEXT NOT NULL CHECK (material_class IN (
    'scholarly_monograph', 'edited_volume', 'journal_article', 'book_chapter',
    'thesis_dissertation', 'conference_paper', 'review', 'reference_work',
    'dictionary_lexicon', 'primary_source_modern_edition', 'traditional_book',
    'archival_document', 'inscription_epigraphy', 'rubbing', 'manuscript',
    'collected_documents', 'catalogue_bibliography', 'other', 'unknown'
  )),
  publication_publisher TEXT CHECK (publication_publisher IS NULL OR (length(publication_publisher) BETWEEN 1 AND 255 AND publication_publisher = trim(publication_publisher))),
  publication_place TEXT CHECK (publication_place IS NULL OR (length(publication_place) BETWEEN 1 AND 255 AND publication_place = trim(publication_place))),
  publication_date TEXT CHECK (publication_date IS NULL OR (length(publication_date) BETWEEN 1 AND 64 AND publication_date = trim(publication_date))),
  edition_number TEXT CHECK (edition_number IS NULL OR (length(edition_number) BETWEEN 1 AND 128 AND edition_number = trim(edition_number))),
  printing TEXT CHECK (printing IS NULL OR (length(printing) BETWEEN 1 AND 128 AND printing = trim(printing))),
  series_title TEXT CHECK (series_title IS NULL OR (length(series_title) BETWEEN 1 AND 255 AND series_title = trim(series_title))),
  volume_part TEXT CHECK (volume_part IS NULL OR (length(volume_part) BETWEEN 1 AND 128 AND volume_part = trim(volume_part))),
  language_label TEXT CHECK (language_label IS NULL OR (length(language_label) BETWEEN 1 AND 128 AND language_label = trim(language_label))),
  carrier_edition_type TEXT CHECK (carrier_edition_type IS NULL OR carrier_edition_type IN (
    'critical_edition', 'annotated_edition', 'collated_edition', 'punctuated_edition',
    'translated_edition', 'facsimile', 'reprint', 'engraved', 'recut',
    'facsimile_engraved', 'movable_type', 'multicolor_print', 'manuscript_copy',
    'hand_copy', 'draft_manuscript', 'facsimile_hand_copy', 'lithograph',
    'letterpress', 'composite_repaired', 'hand_copy_repaired', 'repaired', 'other', 'unknown'
  )),
  carrier_edition_statement TEXT CHECK (carrier_edition_statement IS NULL OR (length(carrier_edition_statement) BETWEEN 1 AND 512 AND carrier_edition_statement = trim(carrier_edition_statement))),
  carrier_facsimile_statement TEXT CHECK (carrier_facsimile_statement IS NULL OR (length(carrier_facsimile_statement) BETWEEN 1 AND 512 AND carrier_facsimile_statement = trim(carrier_facsimile_statement))),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_by_account_id TEXT NOT NULL,
  updated_by_account_id TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  UNIQUE (record_id, owner_domain_id),
  FOREIGN KEY (record_id, owner_domain_id) REFERENCES scholarly_records(id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (owner_domain_id) REFERENCES ownership_domains(id) ON DELETE RESTRICT,
  FOREIGN KEY (created_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  FOREIGN KEY (updated_by_account_id) REFERENCES accounts(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE scholarly_bibliographic_contributors (
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128 AND id NOT GLOB '*[^A-Za-z0-9_-]*'),
  record_id TEXT NOT NULL,
  owner_domain_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 63),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 255 AND label = trim(label)),
  role TEXT NOT NULL CHECK (role IN (
    'author', 'editor', 'compiler', 'translator', 'annotator', 'collator',
    'punctuator', 'commentator', 'reviser', 'selector', 'organizer', 'other'
  )),
  role_label TEXT CHECK (role_label IS NULL OR (length(role_label) BETWEEN 1 AND 64 AND role_label = trim(role_label))),
  authority_id TEXT,
  PRIMARY KEY (record_id, id),
  UNIQUE (record_id, position),
  FOREIGN KEY (record_id, owner_domain_id) REFERENCES scholarly_bibliographic_profiles(record_id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (authority_id, owner_domain_id) REFERENCES scholarly_authorities(id, owner_domain_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE scholarly_bibliographic_source_editions (
  record_id TEXT PRIMARY KEY,
  owner_domain_id TEXT NOT NULL,
  dynasty TEXT CHECK (dynasty IS NULL OR (length(dynasty) BETWEEN 1 AND 64 AND dynasty = trim(dynasty))),
  reign_title TEXT CHECK (reign_title IS NULL OR (length(reign_title) BETWEEN 1 AND 64 AND reign_title = trim(reign_title))),
  reign_year TEXT CHECK (reign_year IS NULL OR (length(reign_year) BETWEEN 1 AND 64 AND reign_year = trim(reign_year))),
  absolute_year INTEGER CHECK (absolute_year IS NULL OR absolute_year BETWEEN -9999 AND 9999),
  printer TEXT CHECK (printer IS NULL OR (length(printer) BETWEEN 1 AND 255 AND printer = trim(printer))),
  imprint TEXT CHECK (imprint IS NULL OR (length(imprint) BETWEEN 1 AND 255 AND imprint = trim(imprint))),
  bookshop TEXT CHECK (bookshop IS NULL OR (length(bookshop) BETWEEN 1 AND 255 AND bookshop = trim(bookshop))),
  institution TEXT CHECK (institution IS NULL OR (length(institution) BETWEEN 1 AND 255 AND institution = trim(institution))),
  printing_place TEXT CHECK (printing_place IS NULL OR (length(printing_place) BETWEEN 1 AND 255 AND printing_place = trim(printing_place))),
  edition_type TEXT CHECK (edition_type IS NULL OR edition_type IN (
    'critical_edition', 'annotated_edition', 'collated_edition', 'punctuated_edition',
    'translated_edition', 'facsimile', 'reprint', 'engraved', 'recut',
    'facsimile_engraved', 'movable_type', 'multicolor_print', 'manuscript_copy',
    'hand_copy', 'draft_manuscript', 'facsimile_hand_copy', 'lithograph',
    'letterpress', 'composite_repaired', 'hand_copy_repaired', 'repaired', 'other', 'unknown'
  )),
  edition_statement TEXT CHECK (edition_statement IS NULL OR (length(edition_statement) BETWEEN 1 AND 512 AND edition_statement = trim(edition_statement))),
  holding_information TEXT CHECK (holding_information IS NULL OR (length(holding_information) BETWEEN 1 AND 512 AND holding_information = trim(holding_information))),
  UNIQUE (record_id, owner_domain_id),
  FOREIGN KEY (record_id, owner_domain_id) REFERENCES scholarly_bibliographic_profiles(record_id, owner_domain_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE scholarly_bibliographic_field_authority (
  record_id TEXT NOT NULL,
  owner_domain_id TEXT NOT NULL,
  field_name TEXT NOT NULL CHECK (field_name IN (
    'materialClass', 'canonicalTitle', 'subtitle', 'alternativeTitles', 'dateStatement', 'identifiers',
    'publication.publisher', 'publication.place', 'publication.publicationDate',
    'publication.editionNumber', 'publication.printing', 'series', 'volume', 'language',
    'carrierEdition.editionType', 'carrierEdition.editionStatement', 'carrierEdition.facsimileStatement',
    'sourceEdition.dynasty', 'sourceEdition.reignTitle', 'sourceEdition.reignYear',
    'sourceEdition.absoluteYear', 'sourceEdition.printer', 'sourceEdition.imprint',
    'sourceEdition.bookshop', 'sourceEdition.institution', 'sourceEdition.printingPlace',
    'sourceEdition.editionType', 'sourceEdition.editionStatement', 'sourceEdition.holdingInformation',
    'contributor.label', 'contributor.role', 'contributor.roleLabel', 'contributor.authorityId'
  )),
  scope_key TEXT NOT NULL DEFAULT '' CHECK (length(scope_key) <= 128 AND scope_key NOT GLOB '*[^A-Za-z0-9_-]*'),
  authority_source TEXT NOT NULL CHECK (authority_source IN ('human', 'ai')),
  source_run_id TEXT,
  actor_account_id TEXT,
  established_at TEXT NOT NULL CHECK (length(established_at) > 0),
  PRIMARY KEY (record_id, field_name, scope_key),
  FOREIGN KEY (record_id, owner_domain_id) REFERENCES scholarly_records(id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (source_run_id, owner_domain_id) REFERENCES scholarly_metadata_suggestion_runs(id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (actor_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CHECK ((authority_source = 'human' AND actor_account_id IS NOT NULL AND source_run_id IS NULL)
    OR (authority_source = 'ai' AND source_run_id IS NOT NULL AND actor_account_id IS NULL)),
  CHECK ((field_name LIKE 'contributor.%' AND length(scope_key) > 0)
    OR (field_name NOT LIKE 'contributor.%' AND scope_key = ''))
) STRICT;

CREATE TABLE scholarly_bibliographic_ruleset_registry (
  contract_version INTEGER NOT NULL CHECK (contract_version = 1),
  ruleset_version TEXT NOT NULL
    CHECK (length(ruleset_version) BETWEEN 1 AND 128 AND ruleset_version = trim(ruleset_version)),
  prompt_version TEXT NOT NULL
    CHECK (length(prompt_version) BETWEEN 1 AND 128 AND prompt_version = trim(prompt_version)),
  admitted_at TEXT NOT NULL CHECK (length(admitted_at) > 0),
  PRIMARY KEY (contract_version, ruleset_version, prompt_version)
) STRICT;

CREATE TABLE "scholarly_bibliographic_ai_runs" (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128 AND id = trim(id)),
  owner_domain_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  suggestion_run_id TEXT NOT NULL,
  contract_version INTEGER NOT NULL CHECK (contract_version = 1),
  ruleset_version TEXT NOT NULL
    CHECK (length(ruleset_version) BETWEEN 1 AND 128 AND ruleset_version = trim(ruleset_version)),
  status TEXT NOT NULL CHECK (status IN ('auto_apply', 'ambiguous', 'no_bibliography')),
  overall_confidence INTEGER NOT NULL CHECK (overall_confidence BETWEEN 0 AND 100),
  structured_output_json TEXT NOT NULL
    CHECK (length(structured_output_json) BETWEEN 2 AND 262144 AND json_valid(structured_output_json)),
  structured_output_sha256 TEXT NOT NULL
    CHECK (length(structured_output_sha256) = 64 AND structured_output_sha256 NOT GLOB '*[^a-f0-9]*'),
  prompt_version TEXT NOT NULL
    CHECK (length(prompt_version) BETWEEN 1 AND 128 AND prompt_version = trim(prompt_version)),
  ocr_engine_id TEXT NOT NULL CHECK (length(ocr_engine_id) BETWEEN 1 AND 1024),
  reasoning_engine_id TEXT NOT NULL CHECK (length(reasoning_engine_id) BETWEEN 1 AND 1024),
  selected_pages_json TEXT NOT NULL CHECK (length(selected_pages_json) BETWEEN 2 AND 256 AND json_valid(selected_pages_json)),
  auto_applied INTEGER NOT NULL CHECK (auto_applied IN (0, 1)),
  applied_fields_json TEXT NOT NULL CHECK (length(applied_fields_json) BETWEEN 2 AND 8192 AND json_valid(applied_fields_json)),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  UNIQUE (suggestion_run_id, owner_domain_id),
  FOREIGN KEY (record_id, owner_domain_id) REFERENCES scholarly_records(id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE RESTRICT,
  FOREIGN KEY (suggestion_run_id, owner_domain_id)
    REFERENCES scholarly_metadata_suggestion_runs(id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (contract_version, ruleset_version, prompt_version)
    REFERENCES scholarly_bibliographic_ruleset_registry(contract_version, ruleset_version, prompt_version) ON DELETE RESTRICT,
  CHECK ((status = 'auto_apply' AND overall_confidence >= 85) OR status <> 'auto_apply'),
  CHECK ((auto_applied = 1 AND status = 'auto_apply') OR auto_applied = 0)
) STRICT;

CREATE TABLE scholarly_search_projection (
  owner_domain_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  projection_version INTEGER NOT NULL,
  canonical_title TEXT,
  title_compact TEXT NOT NULL,
  title_pinyin TEXT NOT NULL,
  title_order TEXT NOT NULL,
  pinyin_order TEXT NOT NULL,
  people_json TEXT NOT NULL CHECK(json_valid(people_json)),
  people_text TEXT NOT NULL,
  identifiers_text TEXT NOT NULL,
  other_text TEXT NOT NULL,
  filters_json TEXT NOT NULL CHECK(json_valid(filters_json)),
  PRIMARY KEY (owner_domain_id, record_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE scholarly_search_dirty (
  owner_domain_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  PRIMARY KEY (owner_domain_id, record_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE scholarly_bibliographic_collection_authority (
  record_id TEXT NOT NULL,
  owner_domain_id TEXT NOT NULL,
  field_name TEXT NOT NULL CHECK (field_name = 'contributors'),
  scope_key TEXT NOT NULL DEFAULT '' CHECK (scope_key = ''),
  authority_source TEXT NOT NULL CHECK (authority_source IN ('human', 'ai')),
  source_run_id TEXT,
  actor_account_id TEXT,
  established_at TEXT NOT NULL CHECK (length(established_at) > 0),
  PRIMARY KEY (record_id, field_name, scope_key),
  FOREIGN KEY (record_id, owner_domain_id) REFERENCES scholarly_records(id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (source_run_id, owner_domain_id) REFERENCES scholarly_metadata_suggestion_runs(id, owner_domain_id) ON DELETE RESTRICT,
  FOREIGN KEY (actor_account_id) REFERENCES accounts(id) ON DELETE RESTRICT,
  CHECK ((authority_source = 'human' AND actor_account_id IS NOT NULL AND source_run_id IS NULL)
    OR (authority_source = 'ai' AND source_run_id IS NOT NULL AND actor_account_id IS NULL))
) STRICT;

CREATE TABLE document_sources (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  file_id TEXT NOT NULL,
  storage_provider TEXT NOT NULL,
  object_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  checksum_algorithm TEXT NOT NULL,
  checksum TEXT NOT NULL,
  recorded_at TEXT NOT NULL CHECK (length(recorded_at) > 0),
  UNIQUE (file_id, id),
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE document_current_sources (
  file_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE RESTRICT,
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE personal_reading_states (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE RESTRICT,
  status TEXT CHECK (status IN ('queued', 'reading', 'finished')),
  important INTEGER NOT NULL CHECK (important IN (0, 1)),
  to_cite INTEGER NOT NULL CHECK (to_cite IN (0, 1)),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, file_id)
) STRICT;

CREATE TABLE personal_collections (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  UNIQUE (account_id, id)
) STRICT;

CREATE TABLE personal_collection_items (
  account_id TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, collection_id, file_id),
  FOREIGN KEY (account_id, collection_id) REFERENCES personal_collections(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE personal_page_notes (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  physical_page INTEGER NOT NULL CHECK (physical_page BETWEEN 1 AND 1000000),
  locator TEXT CHECK (length(locator) BETWEEN 1 AND 200),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 20000),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE personal_reader_progress (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  physical_page INTEGER NOT NULL CHECK (physical_page BETWEEN 1 AND 1000000),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, file_id, source_id),
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE personal_text_highlights (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  physical_page INTEGER NOT NULL CHECK (physical_page BETWEEN 1 AND 1000000),
  selected_text TEXT NOT NULL CHECK (length(selected_text) BETWEEN 1 AND 10000),
  rectangles TEXT NOT NULL CHECK (json_valid(rectangles) AND json_type(rectangles) = 'array' AND json_array_length(rectangles) BETWEEN 1 AND 100),
  color TEXT NOT NULL CHECK (color IN ('yellow', 'green', 'blue', 'pink')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE personal_local_ocr_pairings (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE RESTRICT,
  code_digest TEXT NOT NULL UNIQUE CHECK (length(code_digest) = 64),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  auth_revision INTEGER NOT NULL CHECK (auth_revision >= 0),
  expires_at TEXT NOT NULL,
  consumed_at TEXT
) STRICT;

CREATE TABLE personal_local_ocr_devices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  token_digest TEXT NOT NULL UNIQUE CHECK (length(token_digest) = 64),
  auth_revision INTEGER NOT NULL CHECK (auth_revision >= 0),
  capabilities TEXT NOT NULL CHECK (length(capabilities) BETWEEN 1 AND 10000),
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  token_expires_at TEXT NOT NULL,
  revoked_at TEXT, transport_features TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(transport_features) AND json_type(transport_features) = 'array'),
  UNIQUE (account_id, id)
) STRICT;

CREATE TABLE personal_local_ocr_results (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  device_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  physical_page INTEGER NOT NULL CHECK (physical_page BETWEEN 1 AND 1000000),
  image_width INTEGER NOT NULL CHECK (image_width BETWEEN 1 AND 2000),
  image_height INTEGER NOT NULL CHECK (image_height BETWEEN 1 AND 2800),
  rotation INTEGER NOT NULL CHECK (rotation IN (0, 90, 180, 270)),
  image_sha256 TEXT NOT NULL CHECK (length(image_sha256) = 64),
  origin TEXT NOT NULL CHECK (origin = 'client_rendered_unverified'),
  machine_json TEXT NOT NULL CHECK (length(machine_json) BETWEEN 1 AND 200000),
  corrected_text TEXT CHECK (length(corrected_text) <= 16000),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (account_id, device_id) REFERENCES personal_local_ocr_devices(account_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE personal_local_ocr_book_jobs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  auth_revision INTEGER NOT NULL,
  client_request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL CHECK (length(request_digest) = 64),
  device_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  page_count INTEGER NOT NULL CHECK (page_count BETWEEN 1 AND 500),
  state TEXT NOT NULL CHECK (state IN ('queued','running','paused','failed','cancelled','succeeded')),
  error_code TEXT,
  failed_physical_page INTEGER CHECK (failed_physical_page BETWEEN 1 AND page_count),
  attempt_id TEXT,
  lease_expires_at TEXT,
  decoded_page_count INTEGER CHECK (decoded_page_count = page_count),
  capabilities_json TEXT NOT NULL CHECK (json_valid(capabilities_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE(account_id, client_request_id),
  FOREIGN KEY(account_id,device_id) REFERENCES personal_local_ocr_devices(account_id,id),
  FOREIGN KEY(file_id,source_id) REFERENCES document_sources(file_id,id)
) STRICT;

CREATE TABLE personal_local_ocr_book_page_receipts (
  job_id TEXT NOT NULL REFERENCES personal_local_ocr_book_jobs(id),
  physical_page INTEGER NOT NULL CHECK (physical_page BETWEEN 1 AND 500),
  result_id TEXT NOT NULL REFERENCES personal_local_ocr_results(id),
  accepted_attempt_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK (length(payload_digest) = 64),
  created_at TEXT NOT NULL,
  PRIMARY KEY(job_id,physical_page)
) STRICT;

CREATE TABLE personal_collection_parents (
  account_id TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  PRIMARY KEY (account_id, collection_id),
  CHECK (collection_id != parent_id),
  FOREIGN KEY (account_id, collection_id) REFERENCES personal_collections(account_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (account_id, parent_id) REFERENCES personal_collections(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE personal_tags (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  UNIQUE (account_id, id)
) STRICT;

CREATE TABLE personal_resource_tags (
  account_id TEXT NOT NULL,
  tag_id TEXT NOT NULL,
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (account_id, tag_id, file_id),
  FOREIGN KEY (account_id, tag_id) REFERENCES personal_tags(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE library_resource_relations (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE RESTRICT,
  parent_file_id TEXT NOT NULL,
  parent_source_id TEXT NOT NULL,
  child_file_id TEXT NOT NULL,
  child_source_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('attachment', 'alternate_scan', 'edition', 'translation', 'transcription', 'version')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  created_by_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  detached_at TEXT CHECK (detached_at IS NULL OR length(detached_at) > 0),
  CHECK (parent_file_id != child_file_id),
  FOREIGN KEY (parent_file_id, parent_source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (child_file_id, child_source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE ai_gateway_role_bindings (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK (role IN ('default', 'chat', 'research', 'translation', 'ocr', 'vision', 'embedding', 'reranking')),
  profile_id TEXT,
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  PRIMARY KEY (account_id, role),
  FOREIGN KEY (account_id, profile_id) REFERENCES ai_gateway_profiles(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE ai_gateway_probe_capabilities (
  capability TEXT PRIMARY KEY CHECK (length(capability) BETWEEN 1 AND 32 AND capability NOT GLOB '*[^a-z_]*')
) STRICT;

CREATE TABLE ai_gateway_execution_approvals (
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL CHECK (profile_revision BETWEEN 1 AND 9007199254740990),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740990),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens BETWEEN 64 AND 4096),
  daily_run_limit INTEGER NOT NULL CHECK (daily_run_limit BETWEEN 1 AND 500),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740990),
  approved_at TEXT NOT NULL CHECK (length(approved_at) > 0),
  revoked_at TEXT CHECK (revoked_at IS NULL OR length(revoked_at) > 0),
  PRIMARY KEY (account_id, profile_id),
  FOREIGN KEY (account_id, profile_id) REFERENCES ai_gateway_profiles(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE ai_gateway_presets (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  instruction TEXT NOT NULL CHECK (length(instruction) BETWEEN 1 AND 4000),
  role TEXT NOT NULL CHECK (role IN ('default', 'chat', 'research', 'translation')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740990),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  archived_at TEXT CHECK (archived_at IS NULL OR length(archived_at) > 0),
  PRIMARY KEY (account_id, id)
) STRICT;

CREATE TABLE ai_gateway_execution_runs (
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL CHECK (profile_revision BETWEEN 1 AND 9007199254740990),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740990),
  adapter_version TEXT NOT NULL CHECK (length(adapter_version) BETWEEN 1 AND 128),
  model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 512),
  action TEXT NOT NULL CHECK (action IN ('translate', 'explain', 'summarize', 'preset', 'ask', 'ask_library', 'research')),
  preset_id TEXT,
  preset_revision INTEGER CHECK (preset_revision BETWEEN 1 AND 9007199254740990),
  role TEXT NOT NULL CHECK (role IN ('default', 'chat', 'research', 'translation', 'ocr', 'vision', 'embedding', 'reranking')),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens BETWEEN 64 AND 4096),
  input_chars INTEGER NOT NULL CHECK (input_chars BETWEEN 1 AND 16000 AND (action IN ('ask', 'ask_library') OR input_chars <= 8000)),
  streamed INTEGER NOT NULL CHECK (streamed IN (0, 1)),
  started_at TEXT NOT NULL CHECK (length(started_at) > 0),
  deadline_at TEXT NOT NULL CHECK (deadline_at > started_at),
  finished_at TEXT CHECK (finished_at IS NULL OR finished_at >= started_at),
  state TEXT NOT NULL CHECK (state IN ('pending', 'completed', 'cancelled', 'failed', 'interrupted')),
  reason_code TEXT CHECK (reason_code IN ('egress_denied', 'connection_failed', 'connection_timeout', 'connection_cancelled', 'provider_auth_failed',
    'provider_rate_limited', 'provider_unavailable', 'provider_response_invalid', 'provider_redirect_refused', 'incomplete_output', 'refused',
    'interrupted', 'source_changed')),
  finish TEXT CHECK (finish IN ('stop', 'length')),
  input_tokens INTEGER CHECK (input_tokens BETWEEN 0 AND 9007199254740990),
  output_tokens INTEGER CHECK (output_tokens BETWEEN 0 AND 9007199254740990),
  output_chars INTEGER CHECK (output_chars BETWEEN 0 AND 1000000),
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, profile_id) REFERENCES ai_gateway_profiles(account_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (account_id, preset_id) REFERENCES ai_gateway_presets(account_id, id) ON DELETE RESTRICT,
  CHECK ((action = 'preset') = (preset_id IS NOT NULL AND preset_revision IS NOT NULL)),
  CHECK (preset_id IS NOT NULL OR preset_revision IS NULL),
  CHECK (action NOT IN ('ask', 'ask_library', 'research') OR (preset_id IS NULL AND preset_revision IS NULL)),
  CHECK ((state = 'pending' AND finished_at IS NULL AND reason_code IS NULL AND finish IS NULL)
    OR (state = 'completed' AND finished_at IS NOT NULL AND reason_code IS NULL AND finish IS NOT NULL)
    OR (state IN ('cancelled', 'failed', 'interrupted') AND finished_at IS NOT NULL AND reason_code IS NOT NULL AND finish IS NULL))
) STRICT;

CREATE TABLE research_source_definitions (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  origin TEXT NOT NULL CHECK (origin GLOB 'https://*' AND length(origin) BETWEEN 9 AND 2048),
  manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json) AND length(manifest_json) BETWEEN 2 AND 32768),
  template_key TEXT CHECK (template_key IS NULL OR template_key IN ('crossref_works', 'openalex_works')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
  PRIMARY KEY (account_id, id)
) STRICT;

CREATE TABLE research_source_accounts (
  account_id TEXT NOT NULL,
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  definition_id TEXT NOT NULL,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 80),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  credential_status TEXT NOT NULL CHECK (credential_status IN ('none', 'configured', 'revoked')),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 0 AND 9007199254740991),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, definition_id) REFERENCES research_source_definitions(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_source_credentials (
  handle TEXT NOT NULL UNIQUE CHECK (length(handle) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  source_account_id TEXT NOT NULL,
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740991),
  origin TEXT NOT NULL CHECK (length(origin) BETWEEN 1 AND 2048),
  key_version TEXT NOT NULL CHECK (length(key_version) BETWEEN 1 AND 128),
  nonce BLOB NOT NULL CHECK (length(nonce) = 12),
  ciphertext BLOB NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 8192),
  tag BLOB NOT NULL CHECK (length(tag) = 16),
  PRIMARY KEY (account_id, source_account_id),
  FOREIGN KEY (account_id, source_account_id) REFERENCES research_source_accounts(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_source_searches (
  account_id TEXT NOT NULL,
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  source_account_id TEXT NOT NULL,
  definition_revision INTEGER NOT NULL CHECK (definition_revision >= 1),
  started_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms BETWEEN 0 AND 60000),
  status TEXT NOT NULL CHECK (status IN ('ok', 'no_results', 'auth_failed', 'rate_limited', 'unavailable', 'timeout',
    'invalid_response', 'egress_denied', 'circuit_open', 'cancelled')),
  result_count INTEGER NOT NULL CHECK (result_count BETWEEN 0 AND 100),
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, source_account_id) REFERENCES research_source_accounts(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE derived_page_text (
  id                TEXT PRIMARY KEY,
  file_id           TEXT NOT NULL,
  source_id         TEXT NOT NULL,
  physical_page     INTEGER NOT NULL CHECK (physical_page BETWEEN 1 AND 1000000),
  derivation        TEXT NOT NULL CHECK (derivation IN ('native_text','ocr_machine','donated_transcription')),
  engine_id         TEXT,
  engine_version    TEXT,
  model_version     TEXT,
  producer_revision TEXT NOT NULL,
  text              TEXT NOT NULL CHECK (length(text) <= 200000),
  text_digest       TEXT NOT NULL CHECK (length(text_digest) = 64),
  line_geometry     TEXT CHECK (line_geometry IS NULL OR json_valid(line_geometry)),
  confidence        REAL,
  truncated         INTEGER NOT NULL CHECK (truncated IN (0,1)),
  recorded_at       TEXT NOT NULL,
  UNIQUE (file_id, source_id, physical_page, derivation, producer_revision),
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE document_text_extractions (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128 AND id NOT GLOB '*[^A-Za-z0-9_-]*'),
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  -- ADR-062 widens this unreleased table in place: shared machine OCR jobs share the queue with native extraction.
  extractor TEXT NOT NULL CHECK (extractor IN ('pdfjs-native-text-v1', 'paddle-ocr-shared-v1')),
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'succeeded', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  attempt_id TEXT CHECK (attempt_id IS NULL OR (length(attempt_id) BETWEEN 1 AND 128 AND attempt_id NOT GLOB '*[^A-Za-z0-9_-]*')),
  worker_id TEXT CHECK (worker_id IS NULL OR (length(worker_id) BETWEEN 1 AND 128 AND worker_id NOT GLOB '*[^A-Za-z0-9_.-]*')),
  lease_expires_at TEXT,
  page_count INTEGER CHECK (page_count IS NULL OR page_count BETWEEN 0 AND 1000000),
  pages_indexed INTEGER CHECK (pages_indexed IS NULL OR pages_indexed BETWEEN 0 AND 500),
  pages_with_text INTEGER CHECK (pages_with_text IS NULL OR pages_with_text BETWEEN 0 AND 500),
  error_code TEXT CHECK (error_code IS NULL OR error_code IN ('invalid_pdf', 'encrypted_pdf', 'source_unavailable', 'timeout', 'limit_exceeded', 'internal_error',
    'engine_unavailable')),
  retry_after TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (file_id, source_id, extractor),
  FOREIGN KEY (file_id, source_id) REFERENCES document_sources(file_id, id) ON DELETE RESTRICT,
  CHECK ((state = 'running') = (attempt_id IS NOT NULL AND worker_id IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK (state != 'succeeded' OR (page_count IS NOT NULL AND pages_indexed IS NOT NULL AND pages_with_text IS NOT NULL AND error_code IS NULL AND finished_at IS NOT NULL)),
  CHECK (state != 'failed' OR (error_code IS NOT NULL AND finished_at IS NOT NULL)),
  CHECK (state IN ('queued', 'running') OR finished_at IS NOT NULL)
) STRICT;

CREATE TABLE derived_page_text_dirty (page_rowid INTEGER PRIMARY KEY) STRICT;

CREATE TABLE ai_ask_preferences (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE RESTRICT,
  text TEXT NOT NULL CHECK (length(text) <= 1000),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740990),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0)
) STRICT;

CREATE TABLE research_agent_conversations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  revision INTEGER NOT NULL CHECK(revision>=1),
  messages_json TEXT NOT NULL CHECK(json_valid(messages_json) AND length(messages_json)<=262144),
  objects_json TEXT NOT NULL CHECK(json_valid(objects_json) AND length(objects_json)<=131072),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id,request_id),
  UNIQUE(id,account_id)
) STRICT;

CREATE TABLE research_agent_runs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  conversation_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  auth_revision INTEGER NOT NULL CHECK(auth_revision>=0),
  envelope_json TEXT NOT NULL CHECK(json_valid(envelope_json) AND length(envelope_json)<=262144),
  status TEXT NOT NULL CHECK(status IN ('queued','running','waiting_input','waiting_approval','waiting_client','paused','completed','partial','failed','cancelled','expired')),
  revision INTEGER NOT NULL CHECK(revision>=1),
  lease_epoch INTEGER NOT NULL CHECK(lease_epoch>=0),
  lease_expires_at TEXT,
  last_event_sequence INTEGER NOT NULL DEFAULT 0 CHECK(last_event_sequence BETWEEN 0 AND 2048),
  evidence_bytes INTEGER NOT NULL DEFAULT 0 CHECK(evidence_bytes>=0),
  operation_receipts_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(operation_receipts_json)),
  pending_approvals_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(pending_approvals_json)),
  checkpoint_id TEXT,
  private_checkpoint_json TEXT CHECK(private_checkpoint_json IS NULL OR (json_valid(private_checkpoint_json) AND length(private_checkpoint_json)<=262144)),
  private_output TEXT NOT NULL DEFAULT '' CHECK(length(private_output)<=262144),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY(conversation_id,account_id) REFERENCES research_agent_conversations(id,account_id) ON DELETE RESTRICT,
  UNIQUE(account_id,request_id),
  UNIQUE(id,account_id)
) STRICT;

CREATE TABLE research_agent_output_chunks (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  offset_units INTEGER NOT NULL CHECK(offset_units>=0),
  length_units INTEGER NOT NULL CHECK(length_units>0),
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  PRIMARY KEY(run_id,chunk_id),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_agent_events (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 2048),
  lease_epoch INTEGER NOT NULL CHECK(lease_epoch>=1),
  type TEXT NOT NULL CHECK(type IN ('run_state','tool_state','evidence_state','approval_state')),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND length(payload_json)<=8192),
  PRIMARY KEY(run_id,sequence),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_agent_read_calls (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  receipt_count INTEGER NOT NULL CHECK(receipt_count BETWEEN 1 AND 32),
  PRIMARY KEY(run_id,tool_call_id),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_agent_source_reads (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  read_index INTEGER NOT NULL CHECK(read_index BETWEEN 0 AND 31),
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  resource_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES scholarly_artifacts(id) ON DELETE RESTRICT,
  artifact_version_id TEXT NOT NULL REFERENCES scholarly_artifact_versions(id) ON DELETE RESTRICT,
  source_id TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK(visibility IN ('source_inherited','account_private')),
  origin_json TEXT NOT NULL CHECK(json_valid(origin_json) AND length(origin_json)<=2048),
  location_json TEXT NOT NULL CHECK(json_valid(location_json) AND length(location_json)<=4096),
  content_sha256 TEXT NOT NULL CHECK(length(content_sha256)=64),
  content_bytes INTEGER NOT NULL CHECK(content_bytes BETWEEN 0 AND 65536),
  issued_at TEXT NOT NULL,
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT,
  FOREIGN KEY(resource_id,source_id) REFERENCES document_sources(file_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(run_id,tool_call_id) REFERENCES research_agent_read_calls(run_id,tool_call_id) ON DELETE RESTRICT,
  UNIQUE(run_id,tool_call_id,read_index)
) STRICT;

CREATE TABLE personal_local_ocr_request_events (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  job_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 3),
  file_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  physical_page INTEGER NOT NULL CHECK(physical_page BETWEEN 1 AND 1000000),
  state TEXT NOT NULL CHECK(state IN ('queued','running','succeeded','failed','cancelled')),
  error_code TEXT,
  attempt_id TEXT,
  result_id TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(account_id,job_id,sequence),
  FOREIGN KEY(file_id,source_id) REFERENCES document_sources(file_id,id)
) STRICT;

CREATE TABLE personal_local_ocr_book_events (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  job_id TEXT NOT NULL REFERENCES personal_local_ocr_book_jobs(id),
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 2048),
  event_kind TEXT NOT NULL CHECK(event_kind IN ('snapshot','created','state_changed','page_saved')),
  state TEXT NOT NULL CHECK(state IN ('queued','running','paused','failed','cancelled','succeeded')),
  error_code TEXT,
  failed_physical_page INTEGER,
  physical_page INTEGER,
  attempt_id TEXT,
  result_id TEXT,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY(account_id,job_id,sequence)
) STRICT;

CREATE TABLE research_agent_proposals (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  run_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  auth_revision INTEGER NOT NULL CHECK(auth_revision>=0),
  operation TEXT NOT NULL CHECK(operation IN ('catalogue_patch','ocr_correction','ocr_retry')),
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  body_json TEXT NOT NULL CHECK(json_valid(body_json) AND length(body_json)<=262144),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT,
  UNIQUE(run_id,tool_call_id),
  UNIQUE(id,account_id,run_id)
) STRICT;

CREATE TABLE research_agent_human_approvals (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  auth_revision INTEGER NOT NULL CHECK(auth_revision>=0),
  proposal_digest TEXT NOT NULL CHECK(length(proposal_digest)=64),
  state TEXT NOT NULL CHECK(state IN ('pending','approved','consumed','revoked')),
  operation_key TEXT,
  approved_at TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  FOREIGN KEY(proposal_id,account_id,run_id) REFERENCES research_agent_proposals(id,account_id,run_id) ON DELETE RESTRICT,
  CHECK((state='pending' AND operation_key IS NULL AND approved_at IS NULL) OR
        (state IN ('approved','consumed') AND operation_key IS NOT NULL AND approved_at IS NOT NULL) OR state='revoked'),
  CHECK((state='consumed' AND consumed_at IS NOT NULL) OR (state!='consumed' AND consumed_at IS NULL)),
  UNIQUE(account_id,operation_key),
  UNIQUE(id,account_id,run_id)
) STRICT;

CREATE TABLE research_agent_operation_receipts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  proposal_tool_call_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL UNIQUE,
  approval_id TEXT NOT NULL UNIQUE,
  operation_key TEXT NOT NULL,
  proposal_digest TEXT NOT NULL CHECK(length(proposal_digest)=64),
  operation TEXT NOT NULL CHECK(operation IN ('catalogue_patch','ocr_correction','ocr_retry')),
  target_json TEXT NOT NULL CHECK(json_valid(target_json) AND length(target_json)<=2048),
  before_sha256 TEXT NOT NULL CHECK(length(before_sha256)=64),
  after_sha256 TEXT NOT NULL CHECK(length(after_sha256)=64),
  outcome_json TEXT NOT NULL CHECK(json_valid(outcome_json) AND length(outcome_json)<=2048),
  committed_at TEXT NOT NULL,
  FOREIGN KEY(proposal_id,account_id,run_id) REFERENCES research_agent_proposals(id,account_id,run_id) ON DELETE RESTRICT,
  FOREIGN KEY(approval_id,account_id,run_id) REFERENCES research_agent_human_approvals(id,account_id,run_id) ON DELETE RESTRICT,
  UNIQUE(account_id,operation_key),
  UNIQUE(run_id,tool_call_id)
) STRICT;

CREATE TABLE research_agent_model_step_outputs (
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  output_json TEXT NOT NULL CHECK(json_valid(output_json) AND length(output_json)<=262144),
  PRIMARY KEY(run_id,step_id),
  FOREIGN KEY(run_id,step_id) REFERENCES research_agent_model_steps(run_id,step_id) ON DELETE RESTRICT,
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_agent_tool_calls (
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  registry_version TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_version TEXT NOT NULL,
  effect TEXT NOT NULL CHECK(effect IN ('read','propose','write')),
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  lease_epoch INTEGER NOT NULL CHECK(lease_epoch>=1),
  state TEXT NOT NULL CHECK(state IN ('running','succeeded','failed','outcome_unknown')),
  reason_code TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  PRIMARY KEY(run_id,call_id),
  UNIQUE(run_id,call_id,account_id),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE research_agent_tool_private (
  run_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  input_json TEXT NOT NULL CHECK(json_valid(input_json) AND length(input_json)<=262144),
  result_json TEXT CHECK(result_json IS NULL OR (json_valid(result_json) AND length(result_json)<=262144)),
  PRIMARY KEY(run_id,call_id),
  FOREIGN KEY(run_id,call_id,account_id) REFERENCES research_agent_tool_calls(run_id,call_id,account_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE personal_ocr_correction_search (
  result_rowid INTEGER PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  result_id TEXT NOT NULL UNIQUE REFERENCES personal_local_ocr_results(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK(revision>=1),
  token_counts_json TEXT NOT NULL CHECK(json_valid(token_counts_json)),
  token_count INTEGER NOT NULL CHECK(token_count>=0)
) STRICT;

CREATE TABLE personal_ocr_correction_dirty (result_rowid INTEGER PRIMARY KEY) STRICT;

CREATE TABLE ai_model_providers (
  id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  protocol TEXT NOT NULL CHECK(protocol IN ('openai_chat','openai_responses','anthropic_messages','google_gemini')),
  execution TEXT NOT NULL CHECK(execution IN ('cloud','member_device')),
  base_url TEXT NOT NULL CHECK(length(base_url) BETWEEN 1 AND 2048),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
  credential_revision INTEGER NOT NULL CHECK(credential_revision BETWEEN 0 AND 9007199254740991),
  credential_status TEXT NOT NULL CHECK(credential_status IN ('missing','configured','revoked')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
  CHECK(execution='cloud' OR protocol='openai_chat'),
  CHECK(archived_at IS NULL OR (enabled=0 AND credential_status!='configured')),
  CHECK(credential_status!='configured' OR (execution='cloud' AND credential_revision>0)),
  UNIQUE(account_id,id)
) STRICT;

CREATE TABLE ai_model_provider_credentials (
  handle TEXT NOT NULL UNIQUE CHECK (length(handle) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740991),
  origin TEXT NOT NULL CHECK (length(origin) BETWEEN 1 AND 2048),
  key_version TEXT NOT NULL CHECK (length(key_version) BETWEEN 1 AND 128),
  nonce BLOB NOT NULL CHECK (length(nonce) = 12),
  ciphertext BLOB NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 8192),
  tag BLOB NOT NULL CHECK (length(tag) = 16),
  aad_format TEXT NOT NULL DEFAULT 'legacy-profile-v1' CHECK(aad_format='legacy-profile-v1'),
  PRIMARY KEY (account_id, provider_id),
  FOREIGN KEY (account_id, provider_id) REFERENCES ai_model_providers(account_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE "research_agent_model_steps" (
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL CHECK(length(step_id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL CHECK(profile_revision>=1),
  credential_revision INTEGER NOT NULL CHECK(credential_revision>=1),
  approval_revision INTEGER NOT NULL CHECK(approval_revision>=1),
  lease_epoch INTEGER NOT NULL CHECK(lease_epoch>=1),
  attempt_id TEXT NOT NULL UNIQUE,
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64),
  codec_version TEXT NOT NULL,
  token_bound_revision TEXT NOT NULL,
  dialect TEXT NOT NULL CHECK(dialect IN ('openai','anthropic','openai_responses','google_gemini')),
  model_id TEXT NOT NULL,
  streaming INTEGER NOT NULL CHECK(streaming IN (0,1)),
  input_reservation INTEGER NOT NULL CHECK(input_reservation>=1),
  output_reservation INTEGER NOT NULL CHECK(output_reservation BETWEEN 64 AND 4096),
  input_tokens INTEGER CHECK(input_tokens IS NULL OR input_tokens BETWEEN 0 AND 1000000000),
  output_tokens INTEGER CHECK(output_tokens IS NULL OR output_tokens BETWEEN 0 AND 1000000000),
  tool_calls INTEGER NOT NULL DEFAULT 0 CHECK(tool_calls BETWEEN 0 AND 256),
  state TEXT NOT NULL CHECK(state IN ('reserved','dispatched','completed','failed','outcome_unknown')),
  reason_code TEXT,
  evidence_receipt_ids_json TEXT NOT NULL CHECK(json_valid(evidence_receipt_ids_json) AND length(evidence_receipt_ids_json)<=8192),
  started_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  dispatched_at TEXT,
  finished_at TEXT, provider_error_code TEXT
  CHECK (provider_error_code IS NULL OR (length(provider_error_code) BETWEEN 1 AND 64
    AND provider_error_code NOT GLOB '*[^a-z0-9_.]*')),
  PRIMARY KEY(run_id,step_id),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT,
  FOREIGN KEY(account_id,profile_id) REFERENCES ai_gateway_profiles(account_id,id) ON DELETE RESTRICT,
  CHECK(state!='completed' OR (input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND finished_at IS NOT NULL)),
  CHECK(state NOT IN ('reserved','dispatched') OR finished_at IS NULL)
) STRICT;

CREATE TABLE research_agent_native_continuity (
  handle TEXT PRIMARY KEY CHECK(length(handle)=36),
  account_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  call_id TEXT NOT NULL CHECK(length(call_id) BETWEEN 1 AND 128),
  binding_digest TEXT NOT NULL CHECK(length(binding_digest)=64),
  evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=64),
  history_revision INTEGER NOT NULL CHECK(history_revision BETWEEN 1 AND 9007199254740991),
  history_position INTEGER NOT NULL CHECK(history_position BETWEEN 0 AND 63),
  history_digest TEXT NOT NULL CHECK(length(history_digest)=64),
  native_state TEXT NOT NULL CHECK(json_valid(native_state) AND json_type(native_state)='array' AND length(CAST(native_state AS BLOB)) BETWEEN 2 AND 65536),
  UNIQUE(run_id,step_id),
  UNIQUE(run_id,call_id),
  UNIQUE(run_id,history_position),
  FOREIGN KEY(run_id,account_id) REFERENCES research_agent_runs(id,account_id) ON DELETE RESTRICT,
  FOREIGN KEY(run_id,step_id) REFERENCES research_agent_model_step_outputs(run_id,step_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE "ai_gateway_profiles" (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 120),
  protocol TEXT NOT NULL CHECK (protocol IN ('openai_compatible', 'native_vendor', 'custom_compatible', 'openai_chat', 'openai_responses', 'anthropic_messages', 'google_gemini')),
  execution TEXT NOT NULL CHECK (execution IN ('cloud', 'member_device')),
  base_url TEXT NOT NULL CHECK (length(base_url) BETWEEN 1 AND 2048),
  model_id TEXT NOT NULL CHECK (length(model_id) BETWEEN 1 AND 512),
  thinking_control TEXT CHECK (thinking_control IS NULL OR thinking_control IN ('thinking_disabled', 'enable_thinking_false',
    'reasoning_effort_minimal', 'thinking_enabled_low', 'thinking_enabled_high', 'thinking_enabled_max')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 0 AND 9007199254740991),
  credential_status TEXT NOT NULL CHECK (credential_status IN ('missing', 'configured', 'revoked')),
  created_at TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at TEXT NOT NULL CHECK (length(updated_at) > 0),
  archived_at TEXT CHECK (archived_at IS NULL OR length(archived_at) > 0),
  provider_id TEXT NOT NULL,
  model_revision INTEGER NOT NULL DEFAULT 1 CHECK(model_revision BETWEEN 1 AND 9007199254740991),
  max_output_tokens INTEGER CHECK(max_output_tokens IS NULL OR max_output_tokens BETWEEN 64 AND 4096),
  capabilities_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(capabilities_json) AND length(capabilities_json)<=2048),
  price_json TEXT CHECK(price_json IS NULL OR (json_valid(price_json) AND length(price_json)<=1024)),
  CHECK (archived_at IS NULL OR (enabled = 0 AND credential_status != 'configured')),
  CHECK (credential_status != 'configured' OR (execution = 'cloud' AND credential_revision > 0)),
  CHECK (thinking_control IS NULL OR (execution = 'cloud' AND (
    (protocol IN ('openai_compatible', 'custom_compatible', 'openai_chat')
      AND thinking_control IN ('thinking_disabled', 'enable_thinking_false', 'reasoning_effort_minimal'))
    OR (protocol IN ('native_vendor', 'anthropic_messages') AND thinking_control IN ('thinking_disabled',
      'thinking_enabled_low', 'thinking_enabled_high', 'thinking_enabled_max'))))),
  FOREIGN KEY(account_id,provider_id) REFERENCES ai_model_providers(account_id,id) ON DELETE RESTRICT,
  UNIQUE(account_id,provider_id,model_id),
  UNIQUE (account_id, id)
) STRICT;

CREATE TABLE "ai_gateway_probe_attempts" (
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  capability TEXT NOT NULL REFERENCES ai_gateway_probe_capabilities(capability) ON DELETE RESTRICT,
  profile_revision INTEGER NOT NULL CHECK (profile_revision BETWEEN 1 AND 9007199254740990),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740990),
  adapter_version TEXT NOT NULL CHECK (length(adapter_version) BETWEEN 1 AND 128),
  thinking_control TEXT NOT NULL CHECK (thinking_control IN ('legacy_unrecorded', 'provider_default', 'thinking_disabled', 'enable_thinking_false',
    'reasoning_effort_minimal', 'thinking_enabled_low', 'thinking_enabled_high', 'thinking_enabled_max')),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens IN (128, 4096)),
  quoted_at TEXT NOT NULL,
  consent_expires_at TEXT NOT NULL CHECK (consent_expires_at > quoted_at),
  consented_at TEXT,
  deadline_at TEXT,
  dispatched_at TEXT,
  finished_at TEXT,
  state TEXT NOT NULL CHECK (state IN ('quoted', 'pending', 'completed', 'cancelled', 'stale', 'interrupted')),
  outcome TEXT CHECK (outcome IN ('supported', 'unsupported', 'temporary_failure')),
  reason_code TEXT CHECK (reason_code IN ('egress_denied', 'connection_failed', 'connection_timeout', 'connection_cancelled', 'provider_auth_failed',
    'discovery_unavailable', 'provider_rate_limited', 'provider_unavailable', 'provider_response_invalid', 'provider_redirect_refused', 'connection_busy',
    'probe_mismatch', 'incomplete_output', 'refused', 'consent_expired', 'source_changed', 'interrupted', 'stream_not_observed')),
  input_tokens INTEGER CHECK (input_tokens BETWEEN 0 AND 9007199254740990),
  output_tokens INTEGER CHECK (output_tokens BETWEEN 0 AND 9007199254740990),
  proof_json TEXT CHECK (proof_json IS NULL OR CASE WHEN json_valid(proof_json) THEN json_type(proof_json) = 'object' AND length(CAST(proof_json AS BLOB)) <= 512 ELSE 0 END),
  PRIMARY KEY (account_id, id),
  UNIQUE (account_id, profile_id, id),
  FOREIGN KEY (account_id, profile_id) REFERENCES ai_gateway_profiles(account_id, id) ON DELETE RESTRICT,
  CHECK ((state = 'quoted' AND consented_at IS NULL AND deadline_at IS NULL AND dispatched_at IS NULL AND finished_at IS NULL AND outcome IS NULL AND reason_code IS NULL)
    OR (state = 'pending' AND consented_at IS NOT NULL AND deadline_at IS NOT NULL AND finished_at IS NULL AND outcome IS NULL AND reason_code IS NULL)
    OR (state = 'completed' AND consented_at IS NOT NULL AND deadline_at IS NOT NULL AND finished_at IS NOT NULL AND outcome IS NOT NULL)
    OR (state IN ('cancelled', 'stale', 'interrupted') AND consented_at IS NOT NULL AND deadline_at IS NOT NULL AND finished_at IS NOT NULL AND outcome IS NULL)),
  CHECK (deadline_at IS NULL OR (deadline_at > consented_at AND deadline_at <= consent_expires_at)),
  CHECK (reason_code IS NULL OR reason_code != 'stream_not_observed' OR (state = 'completed' AND outcome = 'temporary_failure')),
  CHECK (outcome IS NULL OR outcome != 'supported' OR reason_code IS NULL),
  CHECK (outcome IS NULL OR outcome != 'unsupported' OR reason_code = 'probe_mismatch'),
  -- A thinking shape needs the larger ceiling, and a standard shape must not ask for it (the wire enforces the same pairing).
  CHECK (thinking_control = 'legacy_unrecorded' OR (thinking_control IN ('thinking_enabled_low', 'thinking_enabled_high', 'thinking_enabled_max') AND max_output_tokens = 4096)
    OR (thinking_control IN ('provider_default', 'thinking_disabled', 'enable_thinking_false', 'reasoning_effort_minimal') AND max_output_tokens = 128))
) STRICT;

CREATE TABLE "ai_gateway_capability_observations" (
  account_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  capability TEXT NOT NULL REFERENCES ai_gateway_probe_capabilities(capability) ON DELETE RESTRICT,
  thinking_control TEXT NOT NULL CHECK (thinking_control IN ('provider_default', 'thinking_disabled', 'enable_thinking_false',
    'reasoning_effort_minimal', 'thinking_enabled_low', 'thinking_enabled_high', 'thinking_enabled_max')),
  profile_revision INTEGER NOT NULL CHECK (profile_revision BETWEEN 1 AND 9007199254740990),
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740990),
  adapter_version TEXT NOT NULL CHECK (length(adapter_version) BETWEEN 1 AND 128),
  attempt_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('supported', 'unsupported', 'temporary_failure')),
  reason_code TEXT CHECK (reason_code IN ('egress_denied', 'connection_failed', 'connection_timeout', 'connection_cancelled', 'provider_auth_failed',
    'discovery_unavailable', 'provider_rate_limited', 'provider_unavailable', 'provider_response_invalid', 'provider_redirect_refused', 'connection_busy',
    'probe_mismatch', 'incomplete_output', 'refused', 'consent_expired', 'source_changed', 'interrupted', 'stream_not_observed')),
  checked_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at > checked_at),
  proof_json TEXT CHECK (proof_json IS NULL OR CASE WHEN json_valid(proof_json) THEN json_type(proof_json) = 'object' AND length(CAST(proof_json AS BLOB)) <= 512 ELSE 0 END),
  CHECK (reason_code IS NULL OR reason_code != 'stream_not_observed' OR status = 'temporary_failure'),
  PRIMARY KEY (account_id, profile_id, capability, thinking_control),
  FOREIGN KEY (account_id, profile_id, attempt_id) REFERENCES "ai_gateway_probe_attempts"(account_id, profile_id, id) ON DELETE RESTRICT
) STRICT;

CREATE VIRTUAL TABLE derived_page_text_fts USING fts5(terms, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0');

CREATE VIRTUAL TABLE personal_ocr_correction_fts USING fts5(
  terms, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0'
);

INSERT INTO "governance_audit_target_types" ("rowid","target_type") VALUES (1,'account');

INSERT INTO "governance_audit_target_types" ("rowid","target_type") VALUES (2,'invitation');

INSERT INTO "governance_audit_target_types" ("rowid","target_type") VALUES (3,'announcement');

INSERT INTO "governance_audit_target_types" ("rowid","target_type") VALUES (4,'file');

INSERT INTO "governance_audit_target_types" ("rowid","target_type") VALUES (5,'folder');

INSERT INTO "governance_audit_target_types" ("rowid","target_type") VALUES (6,'library');

INSERT INTO "governance_audit_target_types" ("rowid","target_type") VALUES (7,'contribution');

INSERT INTO "governance_audit_target_types" ("rowid","target_type") VALUES (8,'credential_reset');

INSERT INTO "governance_audit_target_types" ("rowid","target_type") VALUES (9,'scholarly_record');

INSERT INTO "governance_audit_target_types" ("rowid","target_type") VALUES (10,'authority');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (1,'auth.login','account');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (2,'auth.logout',NULL);

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (3,'auth.password_change',NULL);

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (4,'accounts.owner_bootstrap','account');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (5,'accounts.register','account');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (6,'accounts.invitation_create','invitation');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (7,'accounts.invitation_revoke','invitation');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (8,'accounts.member_state_change','account');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (9,'announcements.create','announcement');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (10,'announcements.edit','announcement');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (11,'announcements.publish','announcement');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (12,'announcements.unpublish','announcement');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (13,'drive.upload_activate','file');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (14,'drive.folder_recycle','folder');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (15,'drive.folder_restore','folder');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (16,'drive.file_recycle','file');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (17,'drive.file_restore','file');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (18,'drive.file_purge_request','file');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (19,'drive.file_purge_complete','file');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (20,'announcements.delete','announcement');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (21,'libraries.create','library');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (22,'libraries.membership_add','library');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (23,'libraries.membership_change','library');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (24,'libraries.membership_remove','library');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (25,'libraries.contribution_submit','contribution');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (26,'libraries.contribution_approve','contribution');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (27,'libraries.contribution_reject','contribution');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (28,'libraries.contribution_withdraw','contribution');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (29,'libraries.resource_admit','contribution');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (30,'libraries.corpus_transition','library');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (31,'accounts.credential_reset_issue','credential_reset');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (32,'auth.credential_reset','credential_reset');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (33,'libraries.metadata_update','scholarly_record');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (34,'libraries.authority_create','authority');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (35,'libraries.authority_update','authority');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (36,'drive.upload_abandon','file');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (37,'libraries.relation_create','library');

INSERT INTO "governance_audit_event_kinds" ("rowid","kind","target_type") VALUES (38,'libraries.relation_update','library');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (1,'invalid_credentials');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (2,'invalid_current_password');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (3,'password_change_conflict');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (4,'password_unchanged');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (5,'invalid_invitation');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (6,'login_unavailable');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (7,'authorization_denied');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (8,'not_found');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (9,'invalid_target');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (10,'invalid_state');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (11,'invalid_input');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (12,'rate_limit_exceeded');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (13,'kdf_overloaded');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (14,'storage_unavailable');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (15,'upload_incomplete');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (16,'upload_metadata_mismatch');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (17,'name_conflict');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (18,'concurrent_change');

INSERT INTO "governance_audit_reason_codes" ("rowid","reason") VALUES (19,'invalid_credential_reset');

INSERT INTO "scholarly_bibliographic_ruleset_registry" ("rowid","contract_version","ruleset_version","prompt_version","admitted_at") VALUES (1,1,'l1-intelligent-library01-v1','l1-intelligent-library01-prompt-v1','2026-08-28T00:00:00.000Z');

INSERT INTO "scholarly_bibliographic_ruleset_registry" ("rowid","contract_version","ruleset_version","prompt_version","admitted_at") VALUES (2,1,'l1-intelligent-library01-v2','l1-intelligent-library01-prompt-v2','2026-08-28T00:00:00.000Z');

INSERT INTO "scholarly_bibliographic_ruleset_registry" ("rowid","contract_version","ruleset_version","prompt_version","admitted_at") VALUES (3,1,'l1-intelligent-library01-v3','l1-intelligent-library01-prompt-v3','2026-08-28T00:00:00.000Z');

INSERT INTO "scholarly_bibliographic_ruleset_registry" ("rowid","contract_version","ruleset_version","prompt_version","admitted_at") VALUES (4,1,'l1-intelligent-library01-v4','l1-intelligent-library01-prompt-v3','2026-08-28T00:00:00.000Z');

INSERT INTO "scholarly_bibliographic_ruleset_registry" ("rowid","contract_version","ruleset_version","prompt_version","admitted_at") VALUES (5,1,'l1-intelligent-library01-v5','l1-intelligent-library01-prompt-v3','2026-08-28T00:00:00.000Z');

INSERT INTO "scholarly_bibliographic_ruleset_registry" ("rowid","contract_version","ruleset_version","prompt_version","admitted_at") VALUES (6,1,'l1-intelligent-library01-v6','l1-intelligent-library01-prompt-v3','2026-08-28T00:00:00.000Z');

INSERT INTO "scholarly_bibliographic_ruleset_registry" ("rowid","contract_version","ruleset_version","prompt_version","admitted_at") VALUES (7,1,'l1-intelligent-library01-v7','l1-intelligent-library01-prompt-v4','2026-08-28T00:00:00.000Z');

INSERT INTO "scholarly_bibliographic_ruleset_registry" ("rowid","contract_version","ruleset_version","prompt_version","admitted_at") VALUES (8,1,'l1-intelligent-library01-v8','l1-intelligent-library01-prompt-v5','2026-08-30T00:00:00.000Z');

INSERT INTO "scholarly_bibliographic_ruleset_registry" ("rowid","contract_version","ruleset_version","prompt_version","admitted_at") VALUES (9,1,'l1-intelligent-library01-v9','l1-intelligent-library01-prompt-v6','2026-08-31T00:00:00.000Z');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (1,'chat');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (2,'stream');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (3,'tools');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (4,'json');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (5,'vision');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (6,'pdf');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (7,'embedding');

INSERT INTO "ai_gateway_probe_capabilities" ("rowid","capability") VALUES (8,'reranking');

DELETE FROM sqlite_sequence;

INSERT INTO sqlite_sequence(name,seq) VALUES('governance_audit_events',0);

CREATE INDEX sessions_account_id_index ON sessions(account_id);

CREATE INDEX sessions_expires_at_index ON sessions(expires_at);

CREATE INDEX invitations_created_by_created_index
  ON invitations(created_by_account_id, created_at DESC, id);

CREATE INDEX invitations_expiry_index
  ON invitations(expires_at, id)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE INDEX announcements_administration_index
  ON announcements(updated_at DESC, id);

CREATE INDEX announcements_effective_index
  ON announcements(is_active, published_at DESC, expires_at, created_at DESC, id);

CREATE INDEX governance_audit_events_actor_index
  ON governance_audit_events(actor_account_id, id DESC)
  WHERE actor_account_id IS NOT NULL;

CREATE UNIQUE INDEX folders_unique_active_root_name
  ON folders(owner_domain_id, name COLLATE NOCASE)
  WHERE parent_id IS NULL AND state = 'active';

CREATE UNIQUE INDEX folders_unique_active_child_name
  ON folders(owner_domain_id, parent_id, name COLLATE NOCASE)
  WHERE parent_id IS NOT NULL AND state = 'active';

CREATE INDEX folders_owner_parent_index
  ON folders(owner_domain_id, parent_id);

CREATE INDEX folders_recycle_group_index
  ON folders(recycle_group_id, id)
  WHERE recycle_group_id IS NOT NULL;

CREATE UNIQUE INDEX files_unique_available_root_name
  ON files(owner_domain_id, display_name COLLATE NOCASE)
  WHERE folder_id IS NULL AND state IN ('pending_upload', 'active');

CREATE UNIQUE INDEX files_unique_available_folder_name
  ON files(owner_domain_id, folder_id, display_name COLLATE NOCASE)
  WHERE folder_id IS NOT NULL AND state IN ('pending_upload', 'active');

CREATE INDEX files_owner_folder_state_index
  ON files(owner_domain_id, folder_id, state);

CREATE INDEX files_state_updated_index
  ON files(state, updated_at, id);

CREATE INDEX files_recycle_group_index
  ON files(recycle_group_id, id)
  WHERE recycle_group_id IS NOT NULL;

CREATE INDEX recycle_groups_owner_created_index
  ON recycle_groups(owner_domain_id, created_at DESC, id);

CREATE UNIQUE INDEX scholarly_artifact_versions_stored_file_unique
  ON scholarly_artifact_versions(stored_file_id);

CREATE INDEX scholarly_records_owner_created_index
  ON scholarly_records(owner_domain_id, created_at DESC, id DESC);

CREATE INDEX scholarly_artifacts_record_index
  ON scholarly_artifacts(owner_domain_id, record_id, created_at, id);

CREATE INDEX scholarly_artifact_versions_artifact_index
  ON scholarly_artifact_versions(owner_domain_id, artifact_id, created_at, id);

CREATE INDEX scholarly_artifact_versions_file_index
  ON scholarly_artifact_versions(stored_file_id);

CREATE INDEX library_memberships_account_index
  ON library_memberships(account_id, library_id);

CREATE INDEX library_memberships_library_role_index
  ON library_memberships(library_id, role, account_id);

CREATE UNIQUE INDEX library_contributions_one_submitted
  ON library_contributions(library_id, artifact_id)
  WHERE state = 'submitted';

CREATE INDEX library_contributions_library_state_index
  ON library_contributions(library_id, state, submitted_at DESC, id DESC);

CREATE INDEX library_contributions_contributor_index
  ON library_contributions(contributor_account_id, library_id, submitted_at DESC, id DESC);

CREATE INDEX library_ownership_promotions_resource_index
  ON library_ownership_promotions(record_id, artifact_id, version_id, file_id);

CREATE UNIQUE INDEX libraries_one_default
  ON libraries(is_default)
  WHERE is_default = 1;

CREATE UNIQUE INDEX credential_resets_one_outstanding_per_account
  ON credential_resets(account_id)
  WHERE consumed_at IS NULL AND superseded_at IS NULL;

CREATE INDEX credential_resets_account_history
  ON credential_resets(account_id, created_at DESC, id DESC);

CREATE INDEX scholarly_record_metadata_domain_index
  ON scholarly_record_metadata(owner_domain_id, material_type, record_id);

CREATE INDEX scholarly_authorities_domain_type_label_index
  ON scholarly_authorities(owner_domain_id, authority_type, canonical_label, id);

CREATE INDEX scholarly_record_authority_links_authority_index
  ON scholarly_record_authority_links(owner_domain_id, authority_id, record_id);

CREATE INDEX scholarly_metadata_suggestion_runs_holding_index
  ON scholarly_metadata_suggestion_runs(owner_domain_id, library_id, file_id, created_at DESC, id DESC);

CREATE INDEX scholarly_metadata_suggestion_candidates_run_index
  ON scholarly_metadata_suggestion_candidates(owner_domain_id, run_id, position);

CREATE INDEX multipart_uploads_stale_idx
  ON multipart_uploads (expires_at, updated_at, owner_domain_id, file_id);

CREATE INDEX derived_compute_jobs_resource_idx
  ON derived_compute_jobs(kind, scope_id, resource_id, created_at DESC, id DESC);

CREATE INDEX derived_compute_jobs_deadline_idx
  ON derived_compute_jobs(state, deadline_at)
  WHERE state IN ('queued', 'running');

CREATE INDEX scholarly_bibliographic_profiles_class_index
  ON scholarly_bibliographic_profiles(owner_domain_id, material_class, record_id);

CREATE INDEX scholarly_bibliographic_contributors_search_index
  ON scholarly_bibliographic_contributors(owner_domain_id, label, role, record_id);

CREATE INDEX scholarly_bibliographic_publication_index
  ON scholarly_bibliographic_profiles(owner_domain_id, publication_publisher, publication_date, record_id);

CREATE INDEX scholarly_bibliographic_source_index
  ON scholarly_bibliographic_source_editions(owner_domain_id, dynasty, reign_title, absolute_year, record_id);

CREATE INDEX derived_compute_jobs_queue_idx
  ON derived_compute_jobs(state, queue_priority, created_at, id)
  WHERE state = 'queued';

CREATE INDEX derived_compute_jobs_local_pull_queue_idx
  ON derived_compute_jobs(provider, state, queue_priority, created_at, id)
  WHERE provider = 'local_pull' AND state = 'queued';

CREATE INDEX derived_compute_jobs_local_pull_lease_idx
  ON derived_compute_jobs(provider, state, lease_expires_at)
  WHERE provider = 'local_pull' AND state = 'running';

CREATE INDEX scholarly_bibliographic_ai_runs_record_index
  ON scholarly_bibliographic_ai_runs(owner_domain_id, record_id, created_at, id);

CREATE INDEX scholarly_artifacts_domain_active_order_index
  ON scholarly_artifacts(owner_domain_id, attachment_state, created_at, id);

CREATE INDEX personal_collections_account ON personal_collections(account_id, created_at DESC, id DESC);

CREATE INDEX personal_collection_items_resource ON personal_collection_items(account_id, file_id, collection_id);

CREATE INDEX personal_page_notes_account_page ON personal_page_notes(account_id, created_at DESC, id DESC);

CREATE INDEX personal_page_notes_resource_page ON personal_page_notes(account_id, file_id, created_at DESC, id DESC);

CREATE INDEX personal_reader_recent ON personal_reader_progress(account_id, updated_at DESC, source_id DESC);

CREATE INDEX personal_text_highlights_page ON personal_text_highlights(account_id, file_id, source_id, id DESC);

CREATE INDEX personal_text_highlights_export ON personal_text_highlights(account_id, id DESC);

CREATE INDEX personal_local_ocr_devices_account ON personal_local_ocr_devices(account_id, created_at DESC);

CREATE INDEX personal_local_ocr_results_page ON personal_local_ocr_results(account_id, file_id, source_id, physical_page, created_at DESC, id DESC);

CREATE UNIQUE INDEX personal_local_ocr_book_one_active_account ON personal_local_ocr_book_jobs(account_id)
  WHERE state IN ('queued','running');

CREATE INDEX personal_local_ocr_book_device_queue ON personal_local_ocr_book_jobs(device_id,state,created_at);

CREATE INDEX personal_local_ocr_book_account_source ON personal_local_ocr_book_jobs(account_id,file_id,source_id,created_at);

CREATE INDEX personal_collection_parents_parent ON personal_collection_parents(account_id, parent_id, collection_id);

CREATE INDEX personal_tags_account ON personal_tags(account_id, created_at DESC, id DESC);

CREATE INDEX personal_resource_tags_resource ON personal_resource_tags(account_id, file_id, tag_id);

CREATE INDEX library_resource_relations_parent ON library_resource_relations(library_id, parent_file_id, id);

CREATE INDEX library_resource_relations_graph ON library_resource_relations(library_id, detached_at, parent_file_id, child_file_id);

CREATE UNIQUE INDEX library_resource_relations_active_unique ON library_resource_relations(
  library_id, parent_file_id, parent_source_id, child_file_id, child_source_id, kind
) WHERE detached_at IS NULL;

CREATE INDEX ai_gateway_execution_runs_account ON ai_gateway_execution_runs(account_id, started_at DESC, id DESC);

CREATE INDEX ai_gateway_execution_runs_profile ON ai_gateway_execution_runs(account_id, profile_id, started_at);

CREATE INDEX ai_gateway_execution_runs_deadline ON ai_gateway_execution_runs(state, deadline_at);

CREATE INDEX research_source_definitions_account ON research_source_definitions(account_id, created_at, id);

CREATE INDEX research_source_accounts_account ON research_source_accounts(account_id, created_at, id);

CREATE INDEX research_source_searches_account ON research_source_searches(account_id, started_at DESC, id DESC);

CREATE INDEX document_text_extractions_queue_idx
  ON document_text_extractions(state, created_at, id)
  WHERE state IN ('queued', 'failed', 'running');

CREATE INDEX research_agent_runs_conversation ON research_agent_runs(account_id,conversation_id,status);

CREATE INDEX research_agent_source_reads_actor ON research_agent_source_reads(account_id,run_id);

CREATE INDEX personal_local_ocr_request_events_account_time
  ON personal_local_ocr_request_events(account_id,recorded_at,job_id);

CREATE INDEX personal_local_ocr_book_events_job_head ON personal_local_ocr_book_events(job_id,sequence);

CREATE INDEX research_agent_operations_run ON research_agent_operation_receipts(account_id,run_id);

CREATE INDEX personal_ocr_correction_account ON personal_ocr_correction_search(account_id,result_id,revision);

CREATE INDEX ai_model_providers_account ON ai_model_providers(account_id,created_at,id);

CREATE INDEX research_agent_model_steps_daily ON research_agent_model_steps(account_id,profile_id,started_at);

CREATE INDEX research_agent_model_steps_budget ON research_agent_model_steps(account_id,run_id,state);

CREATE UNIQUE INDEX research_agent_model_steps_one_pending ON research_agent_model_steps(run_id) WHERE state IN ('reserved','dispatched');

CREATE INDEX research_agent_receipts_recovery ON research_agent_operation_receipts(account_id, operation, committed_at DESC, id DESC);

CREATE INDEX ai_gateway_profiles_account ON ai_gateway_profiles(account_id, created_at, id);

CREATE INDEX ai_gateway_probe_attempts_account ON ai_gateway_probe_attempts(account_id, quoted_at DESC, id DESC);

CREATE INDEX ai_gateway_probe_attempts_deadline ON ai_gateway_probe_attempts(state, deadline_at);

CREATE VIEW ai_gateway_credentials AS SELECT handle,account_id,provider_id AS profile_id,credential_revision,origin,key_version,nonce,ciphertext,tag FROM ai_model_provider_credentials;

CREATE TRIGGER accounts_role_guard_insert
BEFORE INSERT ON accounts
WHEN NEW.role IS NULL OR NEW.role NOT IN ('owner', 'member')
BEGIN
  SELECT RAISE(ABORT, 'account role is required');
END;

CREATE TRIGGER accounts_role_guard_update
BEFORE UPDATE OF role ON accounts
WHEN NEW.role IS NULL OR NEW.role NOT IN ('owner', 'member')
BEGIN
  SELECT RAISE(ABORT, 'account role is required');
END;

CREATE TRIGGER accounts_state_auth_revision_guard
BEFORE UPDATE OF state ON accounts
WHEN NEW.state <> OLD.state AND NEW.auth_revision <> OLD.auth_revision + 1
BEGIN
  SELECT RAISE(ABORT, 'account state change must advance auth revision');
END;

CREATE TRIGGER governance_audit_events_shape_guard
BEFORE INSERT ON governance_audit_events
WHEN NOT (
  (
    NEW.outcome = 'succeeded'
    AND (
      ((SELECT target_type FROM governance_audit_event_kinds WHERE kind = NEW.action) IS NULL AND NEW.target_id IS NULL)
      OR ((SELECT target_type FROM governance_audit_event_kinds WHERE kind = NEW.action) IS NOT NULL AND NEW.target_id IS NOT NULL)
    )
  )
  OR (NEW.outcome <> 'succeeded' AND NEW.target_id IS NULL)
)
BEGIN
  SELECT RAISE(ABORT, 'invalid governance audit event shape');
END;

CREATE TRIGGER governance_audit_events_immutable
BEFORE UPDATE ON governance_audit_events
BEGIN
  SELECT RAISE(ABORT, 'governance audit events are immutable');
END;

CREATE TRIGGER governance_audit_target_types_no_update
BEFORE UPDATE ON governance_audit_target_types
BEGIN
  SELECT RAISE(ABORT, 'governance audit registries are append-only');
END;

CREATE TRIGGER governance_audit_target_types_no_delete
BEFORE DELETE ON governance_audit_target_types
BEGIN
  SELECT RAISE(ABORT, 'governance audit registries are append-only');
END;

CREATE TRIGGER governance_audit_event_kinds_no_update
BEFORE UPDATE ON governance_audit_event_kinds
BEGIN
  SELECT RAISE(ABORT, 'governance audit registries are append-only');
END;

CREATE TRIGGER governance_audit_event_kinds_no_delete
BEFORE DELETE ON governance_audit_event_kinds
BEGIN
  SELECT RAISE(ABORT, 'governance audit registries are append-only');
END;

CREATE TRIGGER governance_audit_reason_codes_no_update
BEFORE UPDATE ON governance_audit_reason_codes
BEGIN
  SELECT RAISE(ABORT, 'governance audit registries are append-only');
END;

CREATE TRIGGER governance_audit_reason_codes_no_delete
BEFORE DELETE ON governance_audit_reason_codes
BEGIN
  SELECT RAISE(ABORT, 'governance audit registries are append-only');
END;

CREATE TRIGGER accounts_create_ownership_domain
AFTER INSERT ON accounts
BEGIN
  INSERT INTO ownership_domains (id, kind, account_id, created_at)
  VALUES ('account:' || NEW.id, 'account', NEW.id, NEW.created_at);
END;

CREATE TRIGGER ownership_domains_identity_immutable
BEFORE UPDATE OF id, kind, account_id ON ownership_domains
BEGIN
  SELECT RAISE(ABORT, 'ownership domain identity is immutable');
END;

CREATE TRIGGER ownership_domains_no_delete
BEFORE DELETE ON ownership_domains
BEGIN
  SELECT RAISE(ABORT, 'ownership domains cannot be deleted');
END;

CREATE TRIGGER folders_prevent_cycles
BEFORE UPDATE OF parent_id ON folders
WHEN NEW.parent_id IS NOT NULL
BEGIN
  SELECT CASE WHEN EXISTS (
    WITH RECURSIVE ancestors(id, owner_domain_id) AS (
      SELECT NEW.parent_id, NEW.owner_domain_id
      UNION ALL
      SELECT folders.parent_id, folders.owner_domain_id
      FROM folders
      JOIN ancestors
        ON folders.id = ancestors.id
       AND folders.owner_domain_id = ancestors.owner_domain_id
      WHERE folders.parent_id IS NOT NULL
    )
    SELECT 1 FROM ancestors
    WHERE id = NEW.id AND owner_domain_id = NEW.owner_domain_id
  ) THEN RAISE(ABORT, 'folder hierarchy cycle') END;
END;

CREATE TRIGGER folders_owner_creator_immutable
BEFORE UPDATE OF owner_domain_id, created_by_account_id ON folders
WHEN NEW.owner_domain_id <> OLD.owner_domain_id
  OR NEW.created_by_account_id <> OLD.created_by_account_id
BEGIN
  SELECT RAISE(ABORT, 'folder ownership and creator are immutable');
END;

CREATE TRIGGER recycle_groups_owner_creator_immutable
BEFORE UPDATE OF owner_domain_id, created_by_account_id ON recycle_groups
WHEN NEW.owner_domain_id <> OLD.owner_domain_id
  OR NEW.created_by_account_id <> OLD.created_by_account_id
BEGIN
  SELECT RAISE(ABORT, 'recycle ownership and initiator are immutable');
END;

CREATE TRIGGER folders_recycle_group_guard_insert
BEFORE INSERT ON folders
WHEN NOT (
  (NEW.state = 'active' AND NEW.recycle_group_id IS NULL)
  OR (
    NEW.state = 'deleted'
    AND NEW.recycle_group_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM recycle_groups
      WHERE id = NEW.recycle_group_id AND owner_domain_id = NEW.owner_domain_id
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid folder recycle provenance');
END;

CREATE TRIGGER folders_recycle_group_guard_update
BEFORE UPDATE OF state, owner_domain_id, recycle_group_id ON folders
WHEN NOT (
  (NEW.state = 'active' AND NEW.recycle_group_id IS NULL)
  OR (
    NEW.state = 'deleted'
    AND NEW.recycle_group_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM recycle_groups
      WHERE id = NEW.recycle_group_id AND owner_domain_id = NEW.owner_domain_id
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid folder recycle provenance');
END;

CREATE TRIGGER files_recycle_group_guard_insert
BEFORE INSERT ON files
WHEN NOT (
  (NEW.state IN ('pending_upload', 'active', 'purged') AND NEW.recycle_group_id IS NULL)
  OR (
    NEW.state IN ('deleted', 'purging')
    AND NEW.recycle_group_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM recycle_groups
      WHERE id = NEW.recycle_group_id AND owner_domain_id = NEW.owner_domain_id
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid file recycle provenance');
END;

CREATE TRIGGER files_recycle_group_guard_update
BEFORE UPDATE OF state, owner_domain_id, recycle_group_id ON files
WHEN NOT (
  (NEW.state IN ('pending_upload', 'active', 'purged') AND NEW.recycle_group_id IS NULL)
  OR (
    NEW.state IN ('deleted', 'purging')
    AND NEW.recycle_group_id IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM recycle_groups
      WHERE id = NEW.recycle_group_id AND owner_domain_id = NEW.owner_domain_id
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid file recycle provenance');
END;

CREATE TRIGGER favorite_files_purge_cleanup
AFTER UPDATE OF state ON files
WHEN NEW.state = 'purged'
BEGIN
  DELETE FROM favorite_files WHERE file_id = NEW.id;
END;

CREATE TRIGGER scholarly_artifact_versions_file_identity_immutable
BEFORE UPDATE OF stored_file_id ON scholarly_artifact_versions
WHEN NEW.stored_file_id IS NOT OLD.stored_file_id
BEGIN
  SELECT RAISE(ABORT, 'scholarly artifact version file identity is immutable');
END;

CREATE TRIGGER scholarly_artifacts_attachment_guard_insert
BEFORE INSERT ON scholarly_artifacts
WHEN NEW.attachment_state = 'attached'
  AND NOT EXISTS (
    SELECT 1
    FROM scholarly_artifact_versions
    JOIN files ON files.id = scholarly_artifact_versions.stored_file_id
    WHERE scholarly_artifact_versions.artifact_id = NEW.id
      AND scholarly_artifact_versions.owner_domain_id = NEW.owner_domain_id
      AND files.owner_domain_id = NEW.owner_domain_id
      AND files.state = 'active'
  )
BEGIN
  SELECT RAISE(ABORT, 'attached scholarly artifact requires a stored file version');
END;

CREATE TRIGGER scholarly_artifacts_attachment_guard_update
BEFORE UPDATE OF attachment_state ON scholarly_artifacts
WHEN NEW.attachment_state = 'attached'
  AND NOT EXISTS (
    SELECT 1
    FROM scholarly_artifact_versions
    JOIN files ON files.id = scholarly_artifact_versions.stored_file_id
    WHERE scholarly_artifact_versions.artifact_id = NEW.id
      AND scholarly_artifact_versions.owner_domain_id = NEW.owner_domain_id
      AND files.owner_domain_id = NEW.owner_domain_id
      AND files.state = 'active'
  )
BEGIN
  SELECT RAISE(ABORT, 'attached scholarly artifact requires a stored file version');
END;

CREATE TRIGGER scholarly_artifact_versions_file_owner_guard_insert
BEFORE INSERT ON scholarly_artifact_versions
WHEN NOT EXISTS (
    SELECT 1 FROM files
    WHERE files.id = NEW.stored_file_id
      AND files.owner_domain_id = NEW.owner_domain_id
      AND files.state = 'active'
  )
BEGIN
  SELECT RAISE(ABORT, 'scholarly artifact version requires an active same-domain file');
END;

CREATE TRIGGER files_prevent_attached_scholarly_purge
BEFORE UPDATE OF state ON files
WHEN NEW.state IN ('purging', 'purged')
  AND EXISTS (
    SELECT 1
    FROM scholarly_artifact_versions
    JOIN scholarly_artifacts
      ON scholarly_artifacts.id = scholarly_artifact_versions.artifact_id
     AND scholarly_artifacts.owner_domain_id = scholarly_artifact_versions.owner_domain_id
    WHERE scholarly_artifact_versions.stored_file_id = OLD.id
      AND scholarly_artifacts.attachment_state = 'attached'
  )
BEGIN
  SELECT RAISE(ABORT, 'stored file remains attached to a scholarly artifact');
END;

CREATE TRIGGER scholarly_records_no_delete
BEFORE DELETE ON scholarly_records
BEGIN
  SELECT RAISE(ABORT, 'scholarly record identity is retained');
END;

CREATE TRIGGER scholarly_artifacts_no_delete
BEFORE DELETE ON scholarly_artifacts
BEGIN
  SELECT RAISE(ABORT, 'scholarly artifact identity is retained');
END;

CREATE TRIGGER scholarly_artifact_versions_no_delete
BEFORE DELETE ON scholarly_artifact_versions
BEGIN
  SELECT RAISE(ABORT, 'scholarly artifact version identity is retained');
END;

CREATE TRIGGER accounts_archived_guard_insert
BEFORE INSERT ON accounts
WHEN NEW.archived_at IS NOT NULL
  AND (NEW.role <> 'member' OR NEW.state <> 'disabled')
BEGIN
  SELECT RAISE(ABORT, 'only a disabled member may be archived');
END;

CREATE TRIGGER accounts_archived_guard_update
BEFORE UPDATE OF state, role, archived_at ON accounts
WHEN
  (
    NEW.archived_at IS NOT NULL
    AND (NEW.role <> 'member' OR NEW.state <> 'disabled')
  )
  OR (
    NEW.archived_at IS NOT OLD.archived_at
    AND (
      OLD.state <> 'disabled'
      OR NEW.state <> 'disabled'
      OR NEW.role <> 'member'
      OR (OLD.archived_at IS NOT NULL AND NEW.archived_at IS NOT NULL)
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'account archival requires a disabled member transition');
END;

CREATE TRIGGER accounts_archive_auth_revision_guard
BEFORE UPDATE OF archived_at ON accounts
WHEN NEW.archived_at IS NOT OLD.archived_at
  AND NEW.auth_revision <> OLD.auth_revision + 1
BEGIN
  SELECT RAISE(ABORT, 'account archive change must advance auth revision');
END;

CREATE TRIGGER libraries_owner_domain_guard_insert
BEFORE INSERT ON libraries
WHEN NOT EXISTS (
  SELECT 1 FROM ownership_domains
  WHERE id = NEW.owner_domain_id
    AND kind = 'library'
    AND account_id IS NULL
    AND id = 'library:' || NEW.id
)
BEGIN
  SELECT RAISE(ABORT, 'library requires its concrete library ownership domain');
END;

CREATE TRIGGER libraries_owner_domain_immutable
BEFORE UPDATE OF id, owner_domain_id, created_by_account_id ON libraries
WHEN NEW.id <> OLD.id
  OR NEW.owner_domain_id <> OLD.owner_domain_id
  OR NEW.created_by_account_id <> OLD.created_by_account_id
BEGIN
  SELECT RAISE(ABORT, 'library identity is immutable');
END;

CREATE TRIGGER library_memberships_active_account_guard_insert
BEFORE INSERT ON library_memberships
WHEN NOT EXISTS (
  SELECT 1 FROM accounts
  WHERE accounts.id = NEW.account_id
    AND accounts.state = 'active'
    AND accounts.archived_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'library membership requires an active account');
END;

CREATE TRIGGER library_memberships_identity_immutable
BEFORE UPDATE OF library_id, account_id ON library_memberships
WHEN NEW.library_id <> OLD.library_id OR NEW.account_id <> OLD.account_id
BEGIN
  SELECT RAISE(ABORT, 'library membership identity is immutable');
END;

CREATE TRIGGER library_memberships_last_manager_guard_update
BEFORE UPDATE OF role ON library_memberships
WHEN OLD.role = 'manager'
  AND NEW.role <> 'manager'
  AND NOT EXISTS (
    SELECT 1
    FROM library_memberships
    JOIN accounts ON accounts.id = library_memberships.account_id
    WHERE library_memberships.library_id = OLD.library_id
      AND library_memberships.account_id <> OLD.account_id
      AND library_memberships.role = 'manager'
      AND accounts.state = 'active'
      AND accounts.archived_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'library requires an effective manager');
END;

CREATE TRIGGER library_memberships_last_manager_guard_delete
BEFORE DELETE ON library_memberships
WHEN OLD.role = 'manager'
  AND NOT EXISTS (
    SELECT 1
    FROM library_memberships
    JOIN accounts ON accounts.id = library_memberships.account_id
    WHERE library_memberships.library_id = OLD.library_id
      AND library_memberships.account_id <> OLD.account_id
      AND library_memberships.role = 'manager'
      AND accounts.state = 'active'
      AND accounts.archived_at IS NULL
  )
BEGIN
  SELECT RAISE(ABORT, 'library requires an effective manager');
END;

CREATE TRIGGER library_contributions_insert_guard
BEFORE INSERT ON library_contributions
WHEN NEW.state <> 'submitted'
  OR NEW.revision <> 0
  OR NEW.reviewed_at IS NOT NULL
  OR NEW.reviewed_by_account_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'library contribution must begin submitted');
END;

CREATE TRIGGER library_ownership_promotions_submission_guard
BEFORE INSERT ON library_ownership_promotions
WHEN NOT EXISTS (
  SELECT 1
  FROM library_contributions
  JOIN scholarly_artifacts
    ON scholarly_artifacts.id = library_contributions.artifact_id
  JOIN scholarly_records
    ON scholarly_records.id = scholarly_artifacts.record_id
   AND scholarly_records.owner_domain_id = scholarly_artifacts.owner_domain_id
  JOIN scholarly_artifact_versions
    ON scholarly_artifact_versions.artifact_id = scholarly_artifacts.id
   AND scholarly_artifact_versions.owner_domain_id = scholarly_artifacts.owner_domain_id
  JOIN files ON files.id = scholarly_artifact_versions.stored_file_id
  JOIN accounts AS contributor_accounts
    ON contributor_accounts.id = library_contributions.contributor_account_id
  JOIN library_memberships AS contributor_membership
    ON contributor_membership.library_id = library_contributions.library_id
   AND contributor_membership.account_id = library_contributions.contributor_account_id
  JOIN library_memberships AS reviewer_membership
    ON reviewer_membership.library_id = library_contributions.library_id
   AND reviewer_membership.account_id = NEW.reviewed_by_account_id
   AND reviewer_membership.role = 'manager'
  JOIN accounts AS reviewer_accounts ON reviewer_accounts.id = NEW.reviewed_by_account_id
  WHERE library_contributions.id = NEW.contribution_id
    AND library_contributions.library_id = NEW.library_id
    AND library_contributions.artifact_id = NEW.artifact_id
    AND library_contributions.contributor_account_id = (
      SELECT account_id FROM ownership_domains WHERE id = scholarly_artifacts.owner_domain_id
    )
    AND library_contributions.state = 'submitted'
    AND contributor_accounts.state = 'active'
    AND contributor_accounts.archived_at IS NULL
    AND reviewer_accounts.state = 'active'
    AND reviewer_accounts.archived_at IS NULL
    AND scholarly_records.id = NEW.record_id
    AND scholarly_artifacts.attachment_state = 'attached'
    AND scholarly_artifact_versions.id = NEW.version_id
    AND files.id = NEW.file_id
    AND files.owner_domain_id = scholarly_artifacts.owner_domain_id
    AND files.state = 'active'
)
BEGIN
  SELECT RAISE(ABORT, 'invalid Library ownership promotion intent');
END;

CREATE TRIGGER library_ownership_promotions_no_update
BEFORE UPDATE ON library_ownership_promotions
BEGIN
  SELECT RAISE(ABORT, 'Library ownership promotion intent is immutable');
END;

CREATE TRIGGER library_contributions_identity_immutable
BEFORE UPDATE OF id, library_id, artifact_id, contributor_account_id ON library_contributions
WHEN NEW.id <> OLD.id
  OR NEW.library_id <> OLD.library_id
  OR NEW.artifact_id <> OLD.artifact_id
  OR NEW.contributor_account_id <> OLD.contributor_account_id
BEGIN
  SELECT RAISE(ABORT, 'library contribution identity is immutable');
END;

CREATE TRIGGER library_contributions_state_guard
BEFORE UPDATE OF state ON library_contributions
WHEN OLD.state <> NEW.state
  AND NOT (OLD.state = 'submitted' AND NEW.state IN ('approved', 'rejected', 'withdrawn'))
BEGIN
  SELECT RAISE(ABORT, 'library contribution state is terminal');
END;

CREATE TRIGGER library_contributions_approval_guard
BEFORE UPDATE OF state ON library_contributions
WHEN OLD.state = 'submitted'
  AND NEW.state = 'approved'
  AND NOT EXISTS (
    SELECT 1
    FROM library_ownership_promotions
    JOIN libraries
      ON libraries.id = library_ownership_promotions.library_id
    JOIN scholarly_artifacts
      ON scholarly_artifacts.id = library_ownership_promotions.artifact_id
     AND scholarly_artifacts.owner_domain_id = libraries.owner_domain_id
    JOIN scholarly_records
      ON scholarly_records.id = library_ownership_promotions.record_id
     AND scholarly_records.id = scholarly_artifacts.record_id
     AND scholarly_records.owner_domain_id = libraries.owner_domain_id
    JOIN scholarly_artifact_versions
      ON scholarly_artifact_versions.id = library_ownership_promotions.version_id
     AND scholarly_artifact_versions.artifact_id = scholarly_artifacts.id
     AND scholarly_artifact_versions.owner_domain_id = libraries.owner_domain_id
    JOIN files
      ON files.id = library_ownership_promotions.file_id
     AND files.id = scholarly_artifact_versions.stored_file_id
     AND files.owner_domain_id = libraries.owner_domain_id
     AND files.state = 'active'
    WHERE library_ownership_promotions.contribution_id = OLD.id
      AND library_ownership_promotions.library_id = OLD.library_id
      AND library_ownership_promotions.artifact_id = OLD.artifact_id
      AND library_ownership_promotions.reviewed_by_account_id = NEW.reviewed_by_account_id
  )
BEGIN
  SELECT RAISE(ABORT, 'approved contribution requires completed Library ownership promotion');
END;

CREATE TRIGGER accounts_last_library_manager_guard
BEFORE UPDATE OF state, archived_at ON accounts
WHEN OLD.state = 'active'
  AND OLD.archived_at IS NULL
  AND (NEW.state <> 'active' OR NEW.archived_at IS NOT NULL)
  AND EXISTS (
    SELECT 1
    FROM library_memberships
    JOIN libraries ON libraries.id = library_memberships.library_id
    WHERE library_memberships.account_id = OLD.id
      AND library_memberships.role = 'manager'
      AND libraries.is_default = 0
  )
  AND EXISTS (
    SELECT 1
    FROM library_memberships
    JOIN libraries ON libraries.id = library_memberships.library_id
    WHERE library_memberships.account_id = OLD.id
      AND library_memberships.role = 'manager'
      AND libraries.is_default = 0
      AND NOT EXISTS (
        SELECT 1
        FROM library_memberships AS other_memberships
        JOIN accounts AS other_accounts ON other_accounts.id = other_memberships.account_id
        WHERE other_memberships.library_id = library_memberships.library_id
          AND other_memberships.account_id <> OLD.id
          AND other_memberships.role = 'manager'
          AND other_accounts.state = 'active'
          AND other_accounts.archived_at IS NULL
      )
  )
BEGIN
  SELECT RAISE(ABORT, 'account is the last effective library manager');
END;

CREATE TRIGGER accounts_create_canonical_library
AFTER INSERT ON accounts
WHEN NEW.role = 'owner'
  AND NOT EXISTS (SELECT 1 FROM libraries WHERE is_default = 1)
BEGIN
  INSERT INTO ownership_domains (id, kind, account_id, created_at)
  VALUES ('library:canonical-library', 'library', NULL, NEW.created_at);

  INSERT INTO libraries (
    id, owner_domain_id, name, created_by_account_id,
    created_at, updated_at, is_default
  ) VALUES (
    'canonical-library', 'library:canonical-library', '资料库', NEW.id,
    NEW.created_at, NEW.updated_at, 1
  );

  INSERT INTO library_memberships (
    library_id, account_id, role, created_at, updated_at
  )
  SELECT
    'canonical-library', account.id,
    CASE WHEN account.role = 'owner' THEN 'manager' ELSE 'member' END,
    account.created_at, account.updated_at
  FROM accounts AS account
  WHERE account.state = 'active' AND account.archived_at IS NULL;
END;

CREATE TRIGGER accounts_join_canonical_library
AFTER INSERT ON accounts
WHEN NEW.state = 'active'
  AND NEW.archived_at IS NULL
  AND EXISTS (SELECT 1 FROM libraries WHERE is_default = 1)
BEGIN
  INSERT OR IGNORE INTO library_memberships (
    library_id, account_id, role, created_at, updated_at
  )
  SELECT
    libraries.id,
    NEW.id,
    CASE WHEN NEW.role = 'owner' THEN 'manager' ELSE 'member' END,
    NEW.created_at,
    NEW.updated_at
  FROM libraries
  WHERE libraries.is_default = 1;
END;

CREATE TRIGGER accounts_rejoin_canonical_library
AFTER UPDATE OF state, archived_at ON accounts
WHEN NEW.state = 'active'
  AND NEW.archived_at IS NULL
  AND (OLD.state <> 'active' OR OLD.archived_at IS NOT NULL)
BEGIN
  INSERT OR IGNORE INTO library_memberships (
    library_id, account_id, role, created_at, updated_at
  )
  SELECT
    libraries.id,
    NEW.id,
    CASE WHEN NEW.role = 'owner' THEN 'manager' ELSE 'member' END,
    NEW.created_at,
    NEW.updated_at
  FROM libraries
  WHERE libraries.is_default = 1;
END;

CREATE TRIGGER libraries_default_identity_immutable
BEFORE UPDATE OF is_default ON libraries
WHEN NEW.is_default <> OLD.is_default
BEGIN
  SELECT RAISE(ABORT, 'canonical Library identity is immutable');
END;

CREATE TRIGGER libraries_default_no_delete
BEFORE DELETE ON libraries
WHEN OLD.is_default = 1
BEGIN
  SELECT RAISE(ABORT, 'canonical Library is retained');
END;

CREATE TRIGGER canonical_library_membership_role_guard
BEFORE UPDATE OF role ON library_memberships
WHEN EXISTS (
  SELECT 1 FROM libraries
  WHERE libraries.id = OLD.library_id AND libraries.is_default = 1
)
AND NEW.role <> (
  SELECT CASE WHEN accounts.role = 'owner' THEN 'manager' ELSE 'member' END
  FROM accounts WHERE accounts.id = OLD.account_id
)
BEGIN
  SELECT RAISE(ABORT, 'canonical Library role follows account authority');
END;

CREATE TRIGGER canonical_library_membership_no_delete
BEFORE DELETE ON library_memberships
WHEN EXISTS (
  SELECT 1 FROM libraries
  WHERE libraries.id = OLD.library_id AND libraries.is_default = 1
)
BEGIN
  SELECT RAISE(ABORT, 'canonical Library membership is automatic');
END;

CREATE TRIGGER canonical_library_file_backfills_no_update
BEFORE UPDATE ON canonical_library_file_backfills
BEGIN
  SELECT RAISE(ABORT, 'canonical Library backfill evidence is immutable');
END;

CREATE TRIGGER canonical_library_file_backfills_no_delete
BEFORE DELETE ON canonical_library_file_backfills
BEGIN
  SELECT RAISE(ABORT, 'canonical Library backfill evidence is retained');
END;

CREATE TRIGGER canonical_library_record_transitions_insert_guard
BEFORE INSERT ON canonical_library_record_transitions
WHEN NOT EXISTS (
  SELECT 1
  FROM scholarly_records
  JOIN ownership_domains
    ON ownership_domains.id = scholarly_records.owner_domain_id
  JOIN libraries ON libraries.id = NEW.library_id
  WHERE scholarly_records.id = NEW.record_id
    AND scholarly_records.owner_domain_id = NEW.source_owner_domain_id
    AND ownership_domains.kind = 'account'
    AND ownership_domains.account_id = NEW.contributor_account_id
    AND libraries.is_default = 1
)
BEGIN
  SELECT RAISE(ABORT, 'invalid canonical Library transition');
END;

CREATE TRIGGER canonical_library_record_transitions_no_update
BEFORE UPDATE ON canonical_library_record_transitions
BEGIN
  SELECT RAISE(ABORT, 'canonical Library transition evidence is immutable');
END;

CREATE TRIGGER canonical_library_record_transitions_no_delete
BEFORE DELETE ON canonical_library_record_transitions
BEGIN
  SELECT RAISE(ABORT, 'canonical Library transition evidence is retained');
END;

CREATE TRIGGER scholarly_records_identity_immutable
BEFORE UPDATE OF id, owner_domain_id, created_by_account_id ON scholarly_records
WHEN NEW.id <> OLD.id
  OR NEW.created_by_account_id <> OLD.created_by_account_id
  OR (
    NEW.owner_domain_id <> OLD.owner_domain_id
    AND NOT EXISTS (
      SELECT 1
      FROM library_ownership_promotions
      JOIN libraries ON libraries.id = library_ownership_promotions.library_id
      WHERE library_ownership_promotions.record_id = OLD.id
        AND libraries.owner_domain_id = NEW.owner_domain_id
    )
    AND NOT EXISTS (
      SELECT 1
      FROM canonical_library_record_transitions
      JOIN libraries ON libraries.id = canonical_library_record_transitions.library_id
      WHERE canonical_library_record_transitions.record_id = OLD.id
        AND canonical_library_record_transitions.source_owner_domain_id = OLD.owner_domain_id
        AND libraries.owner_domain_id = NEW.owner_domain_id
        AND libraries.is_default = 1
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'scholarly record identity is immutable');
END;

CREATE TRIGGER scholarly_artifacts_identity_immutable
BEFORE UPDATE OF id, owner_domain_id, record_id ON scholarly_artifacts
WHEN NEW.id <> OLD.id
  OR NEW.record_id <> OLD.record_id
  OR (
    NEW.owner_domain_id <> OLD.owner_domain_id
    AND NOT EXISTS (
      SELECT 1
      FROM library_ownership_promotions
      JOIN libraries ON libraries.id = library_ownership_promotions.library_id
      WHERE library_ownership_promotions.artifact_id = OLD.id
        AND libraries.owner_domain_id = NEW.owner_domain_id
    )
    AND NOT EXISTS (
      SELECT 1
      FROM canonical_library_record_transitions
      JOIN libraries ON libraries.id = canonical_library_record_transitions.library_id
      WHERE canonical_library_record_transitions.record_id = OLD.record_id
        AND canonical_library_record_transitions.source_owner_domain_id = OLD.owner_domain_id
        AND libraries.owner_domain_id = NEW.owner_domain_id
        AND libraries.is_default = 1
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'scholarly artifact identity is immutable');
END;

CREATE TRIGGER scholarly_artifact_versions_identity_immutable
BEFORE UPDATE OF id, owner_domain_id, artifact_id ON scholarly_artifact_versions
WHEN NEW.id <> OLD.id
  OR NEW.artifact_id <> OLD.artifact_id
  OR (
    NEW.owner_domain_id <> OLD.owner_domain_id
    AND NOT EXISTS (
      SELECT 1
      FROM library_ownership_promotions
      JOIN libraries ON libraries.id = library_ownership_promotions.library_id
      WHERE library_ownership_promotions.version_id = OLD.id
        AND libraries.owner_domain_id = NEW.owner_domain_id
    )
    AND NOT EXISTS (
      SELECT 1
      FROM scholarly_artifacts
      JOIN canonical_library_record_transitions
        ON canonical_library_record_transitions.record_id = scholarly_artifacts.record_id
      JOIN libraries ON libraries.id = canonical_library_record_transitions.library_id
      WHERE scholarly_artifacts.id = OLD.artifact_id
        AND canonical_library_record_transitions.source_owner_domain_id = OLD.owner_domain_id
        AND libraries.owner_domain_id = NEW.owner_domain_id
        AND libraries.is_default = 1
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'scholarly artifact version identity is immutable');
END;

CREATE TRIGGER scholarly_artifact_versions_file_owner_guard_update
BEFORE UPDATE OF stored_file_id, owner_domain_id ON scholarly_artifact_versions
WHEN NOT EXISTS (
    SELECT 1 FROM files
    WHERE files.id = NEW.stored_file_id
      AND files.owner_domain_id = NEW.owner_domain_id
      AND files.state = 'active'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM library_ownership_promotions
    JOIN libraries ON libraries.id = library_ownership_promotions.library_id
    WHERE library_ownership_promotions.version_id = NEW.id
      AND library_ownership_promotions.file_id = NEW.stored_file_id
      AND libraries.owner_domain_id = NEW.owner_domain_id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM scholarly_artifacts
    JOIN canonical_library_record_transitions
      ON canonical_library_record_transitions.record_id = scholarly_artifacts.record_id
    JOIN libraries ON libraries.id = canonical_library_record_transitions.library_id
    WHERE scholarly_artifacts.id = NEW.artifact_id
      AND canonical_library_record_transitions.source_owner_domain_id = OLD.owner_domain_id
      AND libraries.owner_domain_id = NEW.owner_domain_id
      AND libraries.is_default = 1
  )
BEGIN
  SELECT RAISE(ABORT, 'scholarly artifact version requires an active same-domain file');
END;

CREATE TRIGGER files_owner_uploader_immutable
BEFORE UPDATE OF owner_domain_id, uploaded_by_account_id ON files
WHEN NEW.uploaded_by_account_id <> OLD.uploaded_by_account_id
  OR (
    NEW.owner_domain_id <> OLD.owner_domain_id
    AND NOT EXISTS (
      SELECT 1
      FROM library_ownership_promotions
      JOIN libraries ON libraries.id = library_ownership_promotions.library_id
      WHERE library_ownership_promotions.file_id = OLD.id
        AND libraries.owner_domain_id = NEW.owner_domain_id
    )
    AND NOT EXISTS (
      SELECT 1
      FROM scholarly_artifact_versions
      JOIN scholarly_artifacts
        ON scholarly_artifacts.id = scholarly_artifact_versions.artifact_id
       AND scholarly_artifacts.owner_domain_id = scholarly_artifact_versions.owner_domain_id
      JOIN canonical_library_record_transitions
        ON canonical_library_record_transitions.record_id = scholarly_artifacts.record_id
      JOIN libraries ON libraries.id = canonical_library_record_transitions.library_id
      WHERE scholarly_artifact_versions.stored_file_id = OLD.id
        AND canonical_library_record_transitions.source_owner_domain_id = OLD.owner_domain_id
        AND libraries.owner_domain_id = NEW.owner_domain_id
        AND libraries.is_default = 1
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'file ownership and uploader are immutable');
END;

CREATE TRIGGER credential_resets_insert_guard
BEFORE INSERT ON credential_resets
WHEN NEW.consumed_at IS NOT NULL OR NEW.superseded_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'credential reset must begin outstanding');
END;

CREATE TRIGGER credential_resets_identity_immutable
BEFORE UPDATE OF id, token_digest, account_id, issued_by_account_id, created_at, expires_at
ON credential_resets
WHEN NEW.id <> OLD.id
  OR NEW.token_digest <> OLD.token_digest
  OR NEW.account_id <> OLD.account_id
  OR NEW.issued_by_account_id <> OLD.issued_by_account_id
  OR NEW.created_at <> OLD.created_at
  OR NEW.expires_at <> OLD.expires_at
BEGIN
  SELECT RAISE(ABORT, 'credential reset identity is immutable');
END;

CREATE TRIGGER credential_resets_transition_guard
BEFORE UPDATE OF consumed_at, superseded_at ON credential_resets
WHEN OLD.consumed_at IS NOT NULL
  OR OLD.superseded_at IS NOT NULL
  OR (NEW.consumed_at IS NULL AND NEW.superseded_at IS NULL)
  OR (NEW.consumed_at IS NOT NULL AND NEW.superseded_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'credential reset transition is terminal');
END;

CREATE TRIGGER credential_resets_no_delete
BEFORE DELETE ON credential_resets
BEGIN
  SELECT RAISE(ABORT, 'credential reset evidence is retained');
END;

CREATE TRIGGER scholarly_record_metadata_library_domain_guard_insert
BEFORE INSERT ON scholarly_record_metadata
WHEN NOT EXISTS (
  SELECT 1 FROM ownership_domains
  WHERE ownership_domains.id = NEW.owner_domain_id
    AND ownership_domains.kind = 'library'
    AND ownership_domains.account_id IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'canonical metadata requires a Library ownership domain');
END;

CREATE TRIGGER scholarly_record_metadata_identity_immutable
BEFORE UPDATE OF record_id, owner_domain_id, contract_version, created_by_account_id
ON scholarly_record_metadata
WHEN NEW.record_id <> OLD.record_id
  OR NEW.owner_domain_id <> OLD.owner_domain_id
  OR NEW.contract_version <> OLD.contract_version
  OR NEW.created_by_account_id <> OLD.created_by_account_id
BEGIN
  SELECT RAISE(ABORT, 'canonical metadata identity is immutable');
END;

CREATE TRIGGER scholarly_record_metadata_type_change_guard
BEFORE UPDATE OF material_type ON scholarly_record_metadata
WHEN NEW.material_type <> OLD.material_type
  AND EXISTS (
    SELECT 1 FROM scholarly_record_type_fields
    WHERE scholarly_record_type_fields.record_id = OLD.record_id
      AND scholarly_record_type_fields.owner_domain_id = OLD.owner_domain_id
  )
BEGIN
  SELECT RAISE(ABORT, 'material type change requires cleared type fields');
END;

CREATE TRIGGER scholarly_record_metadata_no_delete
BEFORE DELETE ON scholarly_record_metadata
BEGIN
  SELECT RAISE(ABORT, 'canonical metadata is retained');
END;

CREATE TRIGGER scholarly_record_type_fields_contract_guard_insert
BEFORE INSERT ON scholarly_record_type_fields
WHEN NOT EXISTS (
  SELECT 1 FROM scholarly_record_metadata
  WHERE scholarly_record_metadata.record_id = NEW.record_id
    AND scholarly_record_metadata.owner_domain_id = NEW.owner_domain_id
    AND (
      (material_type = 'book' AND NEW.field_name IN ('edition_statement', 'volume_statement'))
      OR (material_type = 'article' AND NEW.field_name IN ('volume_statement', 'issue_statement', 'locator'))
      OR (material_type = 'manuscript' AND NEW.field_name IN ('shelfmark', 'support_statement', 'extent_statement', 'script_statement'))
      OR (material_type = 'inscription' AND NEW.field_name IN ('object_type', 'material_statement', 'dimensions_statement', 'script_statement'))
      OR (material_type = 'archival_document' AND NEW.field_name IN ('document_type', 'fonds_or_collection', 'series_statement', 'reference_code'))
    )
    AND length(NEW.value) <= CASE
      WHEN NEW.field_name IN ('fonds_or_collection', 'series_statement') THEN 255
      WHEN material_type = 'article' AND NEW.field_name IN ('volume_statement', 'issue_statement') THEN 64
      ELSE 128
    END
)
BEGIN
  SELECT RAISE(ABORT, 'invalid material type field');
END;

CREATE TRIGGER scholarly_record_type_fields_contract_guard_update
BEFORE UPDATE ON scholarly_record_type_fields
BEGIN
  SELECT RAISE(ABORT, 'material type fields are replaced, not updated');
END;

CREATE TRIGGER scholarly_authorities_library_domain_guard_insert
BEFORE INSERT ON scholarly_authorities
WHEN NOT EXISTS (
  SELECT 1 FROM ownership_domains
  WHERE ownership_domains.id = NEW.owner_domain_id
    AND ownership_domains.kind = 'library'
    AND ownership_domains.account_id IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'authority requires a Library ownership domain');
END;

CREATE TRIGGER scholarly_authorities_identity_immutable
BEFORE UPDATE OF id, owner_domain_id, authority_type, created_by_account_id
ON scholarly_authorities
WHEN NEW.id <> OLD.id
  OR NEW.owner_domain_id <> OLD.owner_domain_id
  OR NEW.authority_type <> OLD.authority_type
  OR NEW.created_by_account_id <> OLD.created_by_account_id
BEGIN
  SELECT RAISE(ABORT, 'authority identity is immutable');
END;

CREATE TRIGGER scholarly_authorities_no_delete
BEFORE DELETE ON scholarly_authorities
BEGIN
  SELECT RAISE(ABORT, 'authority identity is retained');
END;

CREATE TRIGGER scholarly_record_authority_links_role_guard_insert
BEFORE INSERT ON scholarly_record_authority_links
WHEN NOT EXISTS (
  SELECT 1 FROM scholarly_authorities
  WHERE scholarly_authorities.id = NEW.authority_id
    AND scholarly_authorities.owner_domain_id = NEW.owner_domain_id
    AND (
      (authority_type = 'person' AND NEW.role IN ('author', 'editor', 'translator', 'compiler', 'scribe', 'sender', 'recipient', 'creator', 'contributor'))
      OR (authority_type = 'place' AND NEW.role IN ('publication_place', 'creation_place', 'discovery_place'))
      OR (authority_type = 'language' AND NEW.role IN ('content_language', 'original_language'))
      OR (authority_type = 'work' AND NEW.role IN ('container_work', 'series_work', 'source_work'))
      OR (authority_type = 'institution' AND NEW.role IN ('publisher', 'holding_institution', 'issuing_body', 'creator'))
    )
)
BEGIN
  SELECT RAISE(ABORT, 'authority role is incompatible with authority type');
END;

CREATE TRIGGER scholarly_record_authority_links_no_update
BEFORE UPDATE ON scholarly_record_authority_links
BEGIN
  SELECT RAISE(ABORT, 'authority links are replaced, not updated');
END;

CREATE TRIGGER scholarly_metadata_suggestion_runs_domain_guard_insert
BEFORE INSERT ON scholarly_metadata_suggestion_runs
WHEN NOT EXISTS (
  SELECT 1
  FROM libraries
  JOIN scholarly_records
    ON scholarly_records.id = NEW.record_id
   AND scholarly_records.owner_domain_id = NEW.owner_domain_id
  JOIN scholarly_artifacts
    ON scholarly_artifacts.record_id = scholarly_records.id
   AND scholarly_artifacts.owner_domain_id = scholarly_records.owner_domain_id
  JOIN scholarly_artifact_versions
    ON scholarly_artifact_versions.artifact_id = scholarly_artifacts.id
   AND scholarly_artifact_versions.owner_domain_id = scholarly_artifacts.owner_domain_id
   AND scholarly_artifact_versions.stored_file_id = NEW.file_id
  JOIN files ON files.id = NEW.file_id
   AND files.owner_domain_id = NEW.owner_domain_id
   AND files.state = 'active'
  WHERE libraries.id = NEW.library_id
    AND libraries.owner_domain_id = NEW.owner_domain_id
)
BEGIN
  SELECT RAISE(ABORT, 'suggestion run requires an active same-domain Library holding');
END;

CREATE TRIGGER scholarly_metadata_suggestion_runs_identity_immutable
BEFORE UPDATE OF id, owner_domain_id, library_id, record_id, file_id,
  ruleset_version, source_version, source_file_revision,
  source_checksum_algorithm, source_checksum, first_pages, last_pages,
  page_count, page_indices, window_complete, created_by_account_id, created_at
ON scholarly_metadata_suggestion_runs
WHEN NEW.id <> OLD.id
  OR NEW.owner_domain_id <> OLD.owner_domain_id
  OR NEW.library_id <> OLD.library_id
  OR NEW.record_id <> OLD.record_id
  OR NEW.file_id <> OLD.file_id
  OR NEW.ruleset_version <> OLD.ruleset_version
  OR NEW.source_version <> OLD.source_version
  OR NEW.source_file_revision <> OLD.source_file_revision
  OR NEW.source_checksum_algorithm IS NOT OLD.source_checksum_algorithm
  OR NEW.source_checksum IS NOT OLD.source_checksum
  OR NEW.first_pages <> OLD.first_pages
  OR NEW.last_pages <> OLD.last_pages
  OR NEW.page_count IS NOT OLD.page_count
  OR NEW.page_indices <> OLD.page_indices
  OR NEW.window_complete <> OLD.window_complete
  OR NEW.created_by_account_id <> OLD.created_by_account_id
  OR NEW.created_at <> OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'suggestion run evidence is immutable');
END;

CREATE TRIGGER scholarly_metadata_suggestion_runs_status_guard_update
BEFORE UPDATE OF status ON scholarly_metadata_suggestion_runs
WHEN NEW.status <> OLD.status
  AND NOT (
    (NEW.status = 'accepted' AND OLD.status IN ('ready', 'ambiguous'))
    OR (NEW.status = 'stale' AND OLD.status IN (
      'ready', 'ambiguous', 'no_suggestions', 'ocr_deferred', 'unsupported'
    ))
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid suggestion run status transition');
END;

CREATE TRIGGER scholarly_metadata_suggestion_runs_no_delete
BEFORE DELETE ON scholarly_metadata_suggestion_runs
BEGIN
  SELECT RAISE(ABORT, 'suggestion run evidence is retained');
END;

CREATE TRIGGER scholarly_metadata_suggestion_candidates_identity_immutable
BEFORE UPDATE ON scholarly_metadata_suggestion_candidates
BEGIN
  SELECT RAISE(ABORT, 'suggestion candidate evidence is immutable');
END;

CREATE TRIGGER scholarly_metadata_suggestion_candidates_no_delete
BEFORE DELETE ON scholarly_metadata_suggestion_candidates
BEGIN
  SELECT RAISE(ABORT, 'suggestion candidate evidence is retained');
END;

CREATE TRIGGER scholarly_metadata_suggestion_candidates_provenance_guard_insert
BEFORE INSERT ON scholarly_metadata_suggestion_candidates
WHEN NEW.evidence_origin = 'legacy_v1'
  OR (
    NEW.evidence_origin = 'ocr'
    AND (
      NEW.source_page_index IS NULL
      OR NEW.ocr_engine IS NULL
      OR NEW.ocr_confidence IS NULL
    )
  )
  OR (
    NEW.evidence_origin <> 'ocr'
    AND (NEW.ocr_engine IS NOT NULL OR NEW.ocr_confidence IS NOT NULL)
  )
  OR (
    NEW.evidence_origin IN ('native_text', 'ocr')
    AND (
      NEW.source_page_index IS NULL
      OR NEW.source_type IN ('embedded_pdf_metadata', 'filename')
    )
  )
  OR (
    NEW.evidence_origin = 'embedded_pdf_metadata'
    AND (NEW.source_type <> 'embedded_pdf_metadata' OR NEW.source_page_index IS NOT NULL)
  )
  OR (
    NEW.evidence_origin = 'filename'
    AND (NEW.source_type <> 'filename' OR NEW.source_page_index IS NOT NULL)
  )
BEGIN
  SELECT RAISE(ABORT, 'invalid suggestion evidence provenance');
END;

CREATE TRIGGER scholarly_bibliographic_profiles_library_domain_guard_insert
BEFORE INSERT ON scholarly_bibliographic_profiles
WHEN NOT EXISTS (
  SELECT 1 FROM ownership_domains
  WHERE ownership_domains.id = NEW.owner_domain_id
    AND ownership_domains.kind = 'library'
    AND ownership_domains.account_id IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'bibliographic profile requires a Library ownership domain');
END;

CREATE TRIGGER scholarly_bibliographic_profiles_identity_immutable
BEFORE UPDATE OF record_id, owner_domain_id, contract_version, created_by_account_id
ON scholarly_bibliographic_profiles
WHEN NEW.record_id <> OLD.record_id OR NEW.owner_domain_id <> OLD.owner_domain_id
  OR NEW.contract_version <> OLD.contract_version OR NEW.created_by_account_id <> OLD.created_by_account_id
BEGIN
  SELECT RAISE(ABORT, 'bibliographic profile identity is immutable');
END;

CREATE TRIGGER scholarly_bibliographic_profiles_no_delete
BEFORE DELETE ON scholarly_bibliographic_profiles
BEGIN
  SELECT RAISE(ABORT, 'bibliographic profile is retained');
END;

CREATE TRIGGER scholarly_bibliographic_contributor_authority_exact_guard_insert
BEFORE INSERT ON scholarly_bibliographic_contributors
WHEN NEW.authority_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM scholarly_authorities
  WHERE scholarly_authorities.id = NEW.authority_id
    AND scholarly_authorities.owner_domain_id = NEW.owner_domain_id
    AND scholarly_authorities.authority_type = 'person'
    AND (
      scholarly_authorities.canonical_label = NEW.label
      OR EXISTS (
        SELECT 1 FROM scholarly_authority_aliases
        WHERE scholarly_authority_aliases.authority_id = scholarly_authorities.id
          AND scholarly_authority_aliases.owner_domain_id = scholarly_authorities.owner_domain_id
          AND scholarly_authority_aliases.alias = NEW.label
      )
    )
)
BEGIN
  SELECT RAISE(ABORT, 'contributor authority binding requires an exact person label or alias match');
END;

CREATE TRIGGER scholarly_bibliographic_field_authority_scope_guard_insert
BEFORE INSERT ON scholarly_bibliographic_field_authority
WHEN NEW.scope_key <> '' AND NOT EXISTS (
  SELECT 1 FROM scholarly_bibliographic_contributors
  WHERE scholarly_bibliographic_contributors.record_id = NEW.record_id
    AND scholarly_bibliographic_contributors.owner_domain_id = NEW.owner_domain_id
    AND scholarly_bibliographic_contributors.id = NEW.scope_key
)
BEGIN
  SELECT RAISE(ABORT, 'field authority contributor scope does not exist');
END;

CREATE TRIGGER scholarly_bibliographic_field_authority_scope_guard_update
BEFORE UPDATE OF record_id, owner_domain_id, field_name, scope_key
ON scholarly_bibliographic_field_authority
BEGIN
  SELECT RAISE(ABORT, 'field authority identity is immutable');
END;

CREATE TRIGGER derived_compute_jobs_transition_guard
BEFORE UPDATE OF state ON derived_compute_jobs
FOR EACH ROW
WHEN OLD.state <> NEW.state
BEGIN
  SELECT CASE
    WHEN OLD.state = 'queued' AND NEW.state IN ('running', 'failed') THEN NULL
    WHEN OLD.state = 'running' AND NEW.state IN ('succeeded', 'failed') THEN NULL
    WHEN OLD.state = 'running' AND NEW.state = 'queued' AND NEW.attempts = OLD.attempts + 1 THEN NULL
    WHEN OLD.state = 'failed' AND NEW.state = 'queued' AND NEW.attempts = OLD.attempts + 1 THEN NULL
    ELSE RAISE(ABORT, 'invalid derived compute job transition')
  END;
END;

CREATE TRIGGER scholarly_bibliographic_ruleset_registry_no_update
BEFORE UPDATE ON scholarly_bibliographic_ruleset_registry
BEGIN
  SELECT RAISE(ABORT, 'bibliographic ruleset admission is immutable');
END;

CREATE TRIGGER scholarly_bibliographic_ruleset_registry_no_delete
BEFORE DELETE ON scholarly_bibliographic_ruleset_registry
BEGIN
  SELECT RAISE(ABORT, 'bibliographic ruleset admission is retained');
END;

CREATE TRIGGER scholarly_bibliographic_ai_runs_no_update
BEFORE UPDATE ON scholarly_bibliographic_ai_runs
BEGIN
  SELECT RAISE(ABORT, 'bibliographic AI evidence is immutable');
END;

CREATE TRIGGER scholarly_bibliographic_ai_runs_no_delete
BEFORE DELETE ON scholarly_bibliographic_ai_runs
BEGIN
  SELECT RAISE(ABORT, 'bibliographic AI evidence is retained');
END;

CREATE TRIGGER search_dirty_scholarly_records_insert
AFTER INSERT ON scholarly_records BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.id);
END;

CREATE TRIGGER search_dirty_scholarly_records_update
AFTER UPDATE ON scholarly_records BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.id);
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.id);
END;

CREATE TRIGGER search_dirty_scholarly_records_delete
AFTER DELETE ON scholarly_records BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.id);
END;

CREATE TRIGGER search_dirty_scholarly_record_metadata_insert
AFTER INSERT ON scholarly_record_metadata BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_metadata_update
AFTER UPDATE ON scholarly_record_metadata BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_metadata_delete
AFTER DELETE ON scholarly_record_metadata BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_alternative_titles_insert
AFTER INSERT ON scholarly_record_alternative_titles BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_alternative_titles_update
AFTER UPDATE ON scholarly_record_alternative_titles BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_alternative_titles_delete
AFTER DELETE ON scholarly_record_alternative_titles BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_identifiers_insert
AFTER INSERT ON scholarly_record_identifiers BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_identifiers_update
AFTER UPDATE ON scholarly_record_identifiers BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_identifiers_delete
AFTER DELETE ON scholarly_record_identifiers BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_type_fields_insert
AFTER INSERT ON scholarly_record_type_fields BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_type_fields_update
AFTER UPDATE ON scholarly_record_type_fields BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_type_fields_delete
AFTER DELETE ON scholarly_record_type_fields BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_authority_links_insert
AFTER INSERT ON scholarly_record_authority_links BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_authority_links_update
AFTER UPDATE ON scholarly_record_authority_links BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_record_authority_links_delete
AFTER DELETE ON scholarly_record_authority_links BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_bibliographic_profiles_insert
AFTER INSERT ON scholarly_bibliographic_profiles BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_bibliographic_profiles_update
AFTER UPDATE ON scholarly_bibliographic_profiles BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_bibliographic_profiles_delete
AFTER DELETE ON scholarly_bibliographic_profiles BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_bibliographic_contributors_insert
AFTER INSERT ON scholarly_bibliographic_contributors BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_bibliographic_contributors_update
AFTER UPDATE ON scholarly_bibliographic_contributors BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_bibliographic_contributors_delete
AFTER DELETE ON scholarly_bibliographic_contributors BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_bibliographic_source_editions_insert
AFTER INSERT ON scholarly_bibliographic_source_editions BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_bibliographic_source_editions_update
AFTER UPDATE ON scholarly_bibliographic_source_editions BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (NEW.owner_domain_id, NEW.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_bibliographic_source_editions_delete
AFTER DELETE ON scholarly_bibliographic_source_editions BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    VALUES (OLD.owner_domain_id, OLD.record_id);
END;

CREATE TRIGGER search_dirty_scholarly_authorities_insert
AFTER INSERT ON scholarly_authorities BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    SELECT owner_domain_id, record_id FROM scholarly_record_authority_links
    WHERE owner_domain_id = NEW.owner_domain_id AND authority_id = NEW.id;
END;

CREATE TRIGGER search_dirty_scholarly_authorities_update
AFTER UPDATE ON scholarly_authorities BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    SELECT owner_domain_id, record_id FROM scholarly_record_authority_links
    WHERE owner_domain_id = OLD.owner_domain_id AND authority_id = OLD.id;
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    SELECT owner_domain_id, record_id FROM scholarly_record_authority_links
    WHERE owner_domain_id = NEW.owner_domain_id AND authority_id = NEW.id;
END;

CREATE TRIGGER search_dirty_scholarly_authorities_delete
AFTER DELETE ON scholarly_authorities BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    SELECT owner_domain_id, record_id FROM scholarly_record_authority_links
    WHERE owner_domain_id = OLD.owner_domain_id AND authority_id = OLD.id;
END;

CREATE TRIGGER search_dirty_scholarly_authority_aliases_insert
AFTER INSERT ON scholarly_authority_aliases BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    SELECT owner_domain_id, record_id FROM scholarly_record_authority_links
    WHERE owner_domain_id = NEW.owner_domain_id AND authority_id = NEW.authority_id;
END;

CREATE TRIGGER search_dirty_scholarly_authority_aliases_update
AFTER UPDATE ON scholarly_authority_aliases BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    SELECT owner_domain_id, record_id FROM scholarly_record_authority_links
    WHERE owner_domain_id = OLD.owner_domain_id AND authority_id = OLD.authority_id;
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    SELECT owner_domain_id, record_id FROM scholarly_record_authority_links
    WHERE owner_domain_id = NEW.owner_domain_id AND authority_id = NEW.authority_id;
END;

CREATE TRIGGER search_dirty_scholarly_authority_aliases_delete
AFTER DELETE ON scholarly_authority_aliases BEGIN
  INSERT OR IGNORE INTO scholarly_search_dirty(owner_domain_id, record_id)
    SELECT owner_domain_id, record_id FROM scholarly_record_authority_links
    WHERE owner_domain_id = OLD.owner_domain_id AND authority_id = OLD.authority_id;
END;

CREATE TRIGGER scholarly_bibliographic_collection_authority_identity_immutable
BEFORE UPDATE OF record_id, owner_domain_id, field_name, scope_key
ON scholarly_bibliographic_collection_authority
BEGIN
  SELECT RAISE(ABORT, 'collection authority identity is immutable');
END;

CREATE TRIGGER document_sources_no_update BEFORE UPDATE ON document_sources
BEGIN SELECT RAISE(ABORT, 'document source is immutable'); END;

CREATE TRIGGER document_sources_no_delete BEFORE DELETE ON document_sources
BEGIN SELECT RAISE(ABORT, 'document source is immutable'); END;

CREATE TRIGGER document_current_sources_match_insert
BEFORE INSERT ON document_current_sources
WHEN NOT EXISTS (
  SELECT 1 FROM document_sources s JOIN files f ON f.id = s.file_id
  WHERE s.id = NEW.source_id AND s.file_id = NEW.file_id AND f.activated_at IS NOT NULL
    AND s.storage_provider = f.storage_provider AND s.object_key = f.object_key
    AND s.size_bytes = f.size_bytes AND s.checksum_algorithm = f.checksum_algorithm AND s.checksum = f.checksum
)
BEGIN SELECT RAISE(ABORT, 'document source does not match file'); END;

CREATE TRIGGER document_current_sources_match_update
BEFORE UPDATE ON document_current_sources
WHEN NEW.file_id != OLD.file_id OR NOT EXISTS (
  SELECT 1 FROM document_sources s JOIN files f ON f.id = s.file_id
  WHERE s.id = NEW.source_id AND s.file_id = NEW.file_id AND f.activated_at IS NOT NULL
    AND s.storage_provider = f.storage_provider AND s.object_key = f.object_key
    AND s.size_bytes = f.size_bytes AND s.checksum_algorithm = f.checksum_algorithm AND s.checksum = f.checksum
)
BEGIN SELECT RAISE(ABORT, 'document source does not match file'); END;

CREATE TRIGGER document_current_sources_no_delete BEFORE DELETE ON document_current_sources
BEGIN SELECT RAISE(ABORT, 'current document source cannot be removed'); END;

CREATE TRIGGER files_capture_inserted_document_source
AFTER INSERT ON files WHEN NEW.activated_at IS NOT NULL
BEGIN
  INSERT INTO document_sources (id, file_id, storage_provider, object_key, size_bytes, checksum_algorithm, checksum, recorded_at)
  VALUES ('src_' || lower(hex(randomblob(16))), NEW.id, NEW.storage_provider, NEW.object_key,
    NEW.size_bytes, NEW.checksum_algorithm, NEW.checksum, NEW.updated_at);
  INSERT INTO document_current_sources (file_id, source_id)
  SELECT NEW.id, id FROM document_sources WHERE rowid = last_insert_rowid();
END;

CREATE TRIGGER files_capture_changed_document_source
AFTER UPDATE OF activated_at, storage_provider, object_key, size_bytes, checksum_algorithm, checksum ON files
WHEN NEW.activated_at IS NOT NULL AND (
  OLD.activated_at IS NULL OR OLD.storage_provider IS NOT NEW.storage_provider
  OR OLD.object_key IS NOT NEW.object_key OR OLD.size_bytes IS NOT NEW.size_bytes
  OR OLD.checksum_algorithm IS NOT NEW.checksum_algorithm OR OLD.checksum IS NOT NEW.checksum
)
BEGIN
  INSERT INTO document_sources (id, file_id, storage_provider, object_key, size_bytes, checksum_algorithm, checksum, recorded_at)
  VALUES ('src_' || lower(hex(randomblob(16))), NEW.id, NEW.storage_provider, NEW.object_key,
    NEW.size_bytes, NEW.checksum_algorithm, NEW.checksum, NEW.updated_at);
  INSERT INTO document_current_sources (file_id, source_id)
  SELECT NEW.id, id FROM document_sources WHERE rowid = last_insert_rowid()
  ON CONFLICT(file_id) DO UPDATE SET source_id = excluded.source_id;
END;

CREATE TRIGGER personal_reading_identity BEFORE UPDATE OF account_id, file_id ON personal_reading_states
WHEN NEW.account_id != OLD.account_id OR NEW.file_id != OLD.file_id
BEGIN SELECT RAISE(ABORT, 'personal reading identity is immutable'); END;

CREATE TRIGGER personal_collection_identity BEFORE UPDATE OF id, account_id ON personal_collections
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id
BEGIN SELECT RAISE(ABORT, 'personal collection identity is immutable'); END;

CREATE TRIGGER personal_note_attachment BEFORE UPDATE OF id, account_id, file_id, source_id, physical_page, created_at ON personal_page_notes
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.file_id != OLD.file_id
  OR NEW.source_id != OLD.source_id OR NEW.physical_page != OLD.physical_page OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'personal note attachment is immutable'); END;

CREATE TRIGGER personal_notes_retain BEFORE DELETE ON personal_page_notes
BEGIN SELECT RAISE(ABORT, 'personal notes require recoverable deletion'); END;

CREATE TRIGGER personal_collections_retain BEFORE DELETE ON personal_collections
BEGIN SELECT RAISE(ABORT, 'personal collections require recoverable archival'); END;

CREATE TRIGGER personal_reader_progress_identity BEFORE UPDATE OF account_id, file_id, source_id ON personal_reader_progress
WHEN NEW.account_id != OLD.account_id OR NEW.file_id != OLD.file_id OR NEW.source_id != OLD.source_id
BEGIN SELECT RAISE(ABORT, 'personal reader progress identity is immutable'); END;

CREATE TRIGGER personal_text_highlight_attachment BEFORE UPDATE OF id, account_id, file_id, source_id, physical_page, selected_text, rectangles, created_at ON personal_text_highlights
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.file_id != OLD.file_id
  OR NEW.source_id != OLD.source_id OR NEW.physical_page != OLD.physical_page OR NEW.created_at != OLD.created_at
  OR NEW.selected_text != OLD.selected_text OR NEW.rectangles != OLD.rectangles
BEGIN SELECT RAISE(ABORT, 'personal highlight attachment is immutable'); END;

CREATE TRIGGER personal_text_highlights_retain BEFORE DELETE ON personal_text_highlights
BEGIN SELECT RAISE(ABORT, 'personal highlights require recoverable deletion'); END;

CREATE TRIGGER personal_local_ocr_device_identity BEFORE UPDATE OF id, account_id, token_digest, auth_revision, capabilities, created_at, token_expires_at ON personal_local_ocr_devices
BEGIN SELECT RAISE(ABORT, 'local OCR device identity is immutable'); END;

CREATE TRIGGER personal_local_ocr_device_retention BEFORE DELETE ON personal_local_ocr_devices
BEGIN SELECT RAISE(ABORT, 'local OCR devices require revocation'); END;

CREATE TRIGGER personal_local_ocr_result_identity BEFORE UPDATE OF id, account_id, device_id, file_id, source_id, physical_page, image_width, image_height, rotation, image_sha256, origin, machine_json, created_at ON personal_local_ocr_results
BEGIN SELECT RAISE(ABORT, 'local OCR machine result is immutable'); END;

CREATE TRIGGER personal_local_ocr_result_retention BEFORE DELETE ON personal_local_ocr_results
BEGIN SELECT RAISE(ABORT, 'local OCR results must be retained'); END;

CREATE TRIGGER personal_local_ocr_device_transport_identity BEFORE UPDATE OF transport_features ON personal_local_ocr_devices
BEGIN SELECT RAISE(ABORT, 'local OCR transport identity is immutable'); END;

CREATE TRIGGER personal_local_ocr_book_identity BEFORE UPDATE OF id,account_id,auth_revision,client_request_id,request_digest,file_id,source_id,page_count,created_at,expires_at ON personal_local_ocr_book_jobs
BEGIN SELECT RAISE(ABORT, 'local OCR book identity is immutable'); END;

CREATE TRIGGER personal_local_ocr_book_retention BEFORE DELETE ON personal_local_ocr_book_jobs
BEGIN SELECT RAISE(ABORT, 'local OCR book jobs must be retained'); END;

CREATE TRIGGER personal_local_ocr_book_receipt_identity BEFORE UPDATE ON personal_local_ocr_book_page_receipts
BEGIN SELECT RAISE(ABORT, 'local OCR book receipt is immutable'); END;

CREATE TRIGGER personal_local_ocr_book_receipt_retention BEFORE DELETE ON personal_local_ocr_book_page_receipts
BEGIN SELECT RAISE(ABORT, 'local OCR book receipt must be retained'); END;

CREATE TRIGGER personal_tag_identity BEFORE UPDATE OF id, account_id ON personal_tags
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id
BEGIN SELECT RAISE(ABORT, 'personal tag identity is immutable'); END;

CREATE TRIGGER personal_tags_retain BEFORE DELETE ON personal_tags
BEGIN SELECT RAISE(ABORT, 'personal tags require recoverable archival'); END;

CREATE TRIGGER library_resource_relations_identity_immutable
BEFORE UPDATE ON library_resource_relations
WHEN NEW.id != OLD.id OR NEW.library_id != OLD.library_id
  OR NEW.parent_file_id != OLD.parent_file_id OR NEW.parent_source_id != OLD.parent_source_id
  OR NEW.child_file_id != OLD.child_file_id OR NEW.child_source_id != OLD.child_source_id
  OR NEW.created_by_account_id != OLD.created_by_account_id OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'resource relation identity is immutable'); END;

CREATE TRIGGER library_resource_relations_domain_insert
BEFORE INSERT ON library_resource_relations
WHEN NOT EXISTS (
  SELECT 1 FROM libraries l JOIN files p ON p.owner_domain_id = l.owner_domain_id
    JOIN files c ON c.owner_domain_id = l.owner_domain_id
    JOIN document_current_sources ps ON ps.file_id = p.id AND ps.source_id = NEW.parent_source_id
    JOIN document_current_sources cs ON cs.file_id = c.id AND cs.source_id = NEW.child_source_id
  WHERE l.id = NEW.library_id AND p.id = NEW.parent_file_id AND c.id = NEW.child_file_id
    AND p.state = 'active' AND c.state = 'active'
)
BEGIN SELECT RAISE(ABORT, 'resource relation requires current Library files'); END;

CREATE TRIGGER ai_gateway_roles_identity BEFORE UPDATE ON ai_gateway_role_bindings
WHEN NEW.account_id != OLD.account_id OR NEW.role != OLD.role
BEGIN SELECT RAISE(ABORT, 'AI role identity is immutable'); END;

CREATE TRIGGER ai_gateway_roles_retain BEFORE DELETE ON ai_gateway_role_bindings
BEGIN SELECT RAISE(ABORT, 'AI role revisions require retained tombstones'); END;

CREATE TRIGGER ai_gateway_probe_capabilities_identity BEFORE UPDATE ON ai_gateway_probe_capabilities
BEGIN SELECT RAISE(ABORT, 'AI capability names are immutable'); END;

CREATE TRIGGER ai_gateway_probe_capabilities_retain BEFORE DELETE ON ai_gateway_probe_capabilities
BEGIN SELECT RAISE(ABORT, 'AI capability registry is append-only'); END;

CREATE TRIGGER ai_gateway_execution_approvals_identity BEFORE UPDATE ON ai_gateway_execution_approvals
WHEN NEW.account_id != OLD.account_id OR NEW.profile_id != OLD.profile_id OR NEW.revision <= OLD.revision
BEGIN SELECT RAISE(ABORT, 'AI usage approval identity is immutable and its revision only advances'); END;

CREATE TRIGGER ai_gateway_execution_approvals_retain BEFORE DELETE ON ai_gateway_execution_approvals
BEGIN SELECT RAISE(ABORT, 'AI usage approvals are revoked, not deleted'); END;

CREATE TRIGGER ai_gateway_presets_identity BEFORE UPDATE ON ai_gateway_presets
WHEN NEW.account_id != OLD.account_id OR NEW.id != OLD.id OR NEW.created_at != OLD.created_at OR NEW.revision <= OLD.revision
BEGIN SELECT RAISE(ABORT, 'AI preset identity is immutable and its revision only advances'); END;

CREATE TRIGGER ai_gateway_presets_retain BEFORE DELETE ON ai_gateway_presets
BEGIN SELECT RAISE(ABORT, 'AI presets are archived, not deleted'); END;

CREATE TRIGGER ai_gateway_presets_limit BEFORE INSERT ON ai_gateway_presets
WHEN (SELECT count(*) FROM ai_gateway_presets WHERE account_id = NEW.account_id) >= 100
BEGIN SELECT RAISE(ABORT, 'AI preset limit reached'); END;

CREATE TRIGGER ai_gateway_execution_runs_identity BEFORE UPDATE ON ai_gateway_execution_runs
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.profile_id != OLD.profile_id OR NEW.profile_revision != OLD.profile_revision
  OR NEW.credential_revision != OLD.credential_revision OR NEW.adapter_version != OLD.adapter_version OR NEW.model_id != OLD.model_id
  OR NEW.action != OLD.action OR NEW.preset_id IS NOT OLD.preset_id OR NEW.preset_revision IS NOT OLD.preset_revision
  OR NEW.role != OLD.role OR NEW.max_output_tokens != OLD.max_output_tokens OR NEW.input_chars != OLD.input_chars
  OR NEW.streamed != OLD.streamed OR NEW.started_at != OLD.started_at OR NEW.deadline_at != OLD.deadline_at
BEGIN SELECT RAISE(ABORT, 'AI run scope is immutable'); END;

CREATE TRIGGER ai_gateway_execution_runs_terminal BEFORE UPDATE ON ai_gateway_execution_runs
WHEN OLD.state != 'pending'
BEGIN SELECT RAISE(ABORT, 'AI run receipts cannot be replayed'); END;

CREATE TRIGGER ai_gateway_execution_runs_pending_retain BEFORE DELETE ON ai_gateway_execution_runs
WHEN OLD.state = 'pending'
BEGIN SELECT RAISE(ABORT, 'Pending AI runs cannot be pruned'); END;

CREATE TRIGGER ai_gateway_execution_runs_limit BEFORE INSERT ON ai_gateway_execution_runs
WHEN (SELECT count(*) FROM ai_gateway_execution_runs WHERE account_id = NEW.account_id) >= 10000
BEGIN SELECT RAISE(ABORT, 'AI run history limit reached'); END;

CREATE TRIGGER research_source_definitions_identity BEFORE UPDATE ON research_source_definitions
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'Research source definition identity is immutable'); END;

CREATE TRIGGER research_source_definitions_revision BEFORE UPDATE ON research_source_definitions
WHEN NEW.revision != OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'Research source definition revision must advance by exactly one'); END;

CREATE TRIGGER research_source_definitions_retain BEFORE DELETE ON research_source_definitions
BEGIN SELECT RAISE(ABORT, 'Research source definitions are archived, not deleted'); END;

CREATE TRIGGER research_source_accounts_identity BEFORE UPDATE ON research_source_accounts
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.definition_id != OLD.definition_id OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'Research source account identity is immutable'); END;

CREATE TRIGGER research_source_accounts_revision BEFORE UPDATE ON research_source_accounts
WHEN NEW.revision != OLD.revision + 1
BEGIN SELECT RAISE(ABORT, 'Research source account revision must advance by exactly one'); END;

CREATE TRIGGER research_source_accounts_retain BEFORE DELETE ON research_source_accounts
BEGIN SELECT RAISE(ABORT, 'Research source accounts are archived, not deleted'); END;

CREATE TRIGGER research_source_credentials_identity BEFORE UPDATE ON research_source_credentials
WHEN NEW.account_id != OLD.account_id OR NEW.source_account_id != OLD.source_account_id
BEGIN SELECT RAISE(ABORT, 'Research source credential account identity is immutable'); END;

CREATE TRIGGER research_source_searches_immutable BEFORE UPDATE ON research_source_searches
BEGIN SELECT RAISE(ABORT, 'Research source search receipts are immutable'); END;

CREATE TRIGGER derived_page_text_append_only BEFORE UPDATE ON derived_page_text
BEGIN SELECT RAISE(ABORT, 'derived page text is append-only'); END;

CREATE TRIGGER derived_page_text_keep_donations BEFORE DELETE ON derived_page_text WHEN OLD.derivation = 'donated_transcription'
BEGIN SELECT RAISE(ABORT, 'donated transcription is authored work'); END;

CREATE TRIGGER document_text_extractions_transition BEFORE UPDATE OF state ON document_text_extractions
WHEN OLD.state <> NEW.state
BEGIN
  SELECT CASE
    WHEN OLD.state IN ('queued', 'failed') AND NEW.state = 'running' AND NEW.attempts = OLD.attempts + 1 THEN NULL
    WHEN OLD.state = 'running' AND NEW.state IN ('succeeded', 'failed') THEN NULL
    ELSE RAISE(ABORT, 'invalid text extraction transition')
  END;
END;

CREATE TRIGGER derived_page_text_mark_dirty AFTER INSERT ON derived_page_text
BEGIN INSERT OR IGNORE INTO derived_page_text_dirty(page_rowid) VALUES (NEW.rowid); END;

CREATE TRIGGER derived_page_text_unindex AFTER DELETE ON derived_page_text
BEGIN
  DELETE FROM derived_page_text_fts WHERE rowid = OLD.rowid;
  DELETE FROM derived_page_text_dirty WHERE page_rowid = OLD.rowid;
END;

CREATE TRIGGER research_agent_output_chunk_immutable BEFORE UPDATE ON research_agent_output_chunks
BEGIN SELECT RAISE(ABORT,'research output chunk identity is immutable'); END;

CREATE TRIGGER research_agent_read_call_immutable BEFORE UPDATE ON research_agent_read_calls
BEGIN SELECT RAISE(ABORT,'research read call identity is immutable'); END;

CREATE TRIGGER research_agent_run_identity_immutable
BEFORE UPDATE OF id,account_id,conversation_id,request_id,request_digest,auth_revision,envelope_json ON research_agent_runs
BEGIN SELECT RAISE(ABORT,'research run identity is immutable'); END;

CREATE TRIGGER research_agent_source_read_immutable BEFORE UPDATE ON research_agent_source_reads
BEGIN SELECT RAISE(ABORT,'research source receipt is immutable'); END;

CREATE TRIGGER research_agent_event_immutable BEFORE UPDATE ON research_agent_events
BEGIN SELECT RAISE(ABORT,'research event is immutable'); END;

CREATE TRIGGER personal_local_ocr_request_event_immutable BEFORE UPDATE ON personal_local_ocr_request_events
BEGIN SELECT RAISE(ABORT,'OCR diagnostic events cannot be rewritten'); END;

CREATE TRIGGER personal_local_ocr_book_event_immutable BEFORE UPDATE ON personal_local_ocr_book_events
BEGIN SELECT RAISE(ABORT,'OCR book events cannot be rewritten'); END;

CREATE TRIGGER personal_local_ocr_book_event_retain BEFORE DELETE ON personal_local_ocr_book_events
BEGIN SELECT RAISE(ABORT,'OCR book event history is retained'); END;

CREATE TRIGGER personal_local_ocr_book_event_created AFTER INSERT ON personal_local_ocr_book_jobs
BEGIN
  INSERT INTO personal_local_ocr_book_events VALUES
    (NEW.account_id,NEW.id,1,'created',NEW.state,NEW.error_code,NEW.failed_physical_page,NULL,NEW.attempt_id,NULL,NEW.updated_at);
END;

CREATE TRIGGER personal_local_ocr_book_event_changed AFTER UPDATE ON personal_local_ocr_book_jobs
WHEN NEW.state IS NOT OLD.state OR NEW.error_code IS NOT OLD.error_code
  OR NEW.failed_physical_page IS NOT OLD.failed_physical_page OR NEW.attempt_id IS NOT OLD.attempt_id
BEGIN
  INSERT INTO personal_local_ocr_book_events
  SELECT NEW.account_id,NEW.id,COALESCE(max(sequence),0)+1,'state_changed',NEW.state,NEW.error_code,
    NEW.failed_physical_page,NULL,COALESCE(NEW.attempt_id,OLD.attempt_id),NULL,NEW.updated_at
  FROM personal_local_ocr_book_events WHERE job_id=NEW.id HAVING COALESCE(max(sequence),0)<2048;
END;

CREATE TRIGGER personal_local_ocr_book_event_page AFTER INSERT ON personal_local_ocr_book_page_receipts
BEGIN
  INSERT INTO personal_local_ocr_book_events
  SELECT j.account_id,j.id,(SELECT COALESCE(max(sequence),0)+1 FROM personal_local_ocr_book_events WHERE job_id=j.id),
    'page_saved',j.state,NULL,NULL,NEW.physical_page,NEW.accepted_attempt_id,NEW.result_id,NEW.created_at
  FROM personal_local_ocr_book_jobs j WHERE j.id=NEW.job_id
    AND (SELECT count(*) FROM personal_local_ocr_book_events WHERE job_id=j.id)<2048;
END;

CREATE TRIGGER research_agent_proposal_immutable BEFORE UPDATE ON research_agent_proposals
BEGIN SELECT RAISE(ABORT,'research proposal is immutable'); END;

CREATE TRIGGER research_agent_approval_identity_immutable
BEFORE UPDATE OF id,proposal_id,account_id,run_id,auth_revision,proposal_digest,expires_at ON research_agent_human_approvals
BEGIN SELECT RAISE(ABORT,'research approval identity is immutable'); END;

CREATE TRIGGER research_agent_approval_transition_guard BEFORE UPDATE ON research_agent_human_approvals
WHEN NOT (
  (OLD.state='pending' AND NEW.state='approved' AND NEW.operation_key IS NOT NULL AND NEW.approved_at IS NOT NULL AND NEW.consumed_at IS NULL) OR
  (OLD.state='pending' AND NEW.state='revoked' AND NEW.operation_key IS NULL AND NEW.approved_at IS NULL AND NEW.consumed_at IS NULL) OR
  (OLD.state='approved' AND NEW.state IN ('consumed','revoked') AND NEW.operation_key IS OLD.operation_key AND NEW.approved_at IS OLD.approved_at) OR
  (NEW.state=OLD.state AND NEW.operation_key IS OLD.operation_key AND NEW.approved_at IS OLD.approved_at AND NEW.consumed_at IS OLD.consumed_at)
)
BEGIN SELECT RAISE(ABORT,'research approval decision is immutable'); END;

CREATE TRIGGER research_agent_operation_receipt_immutable BEFORE UPDATE ON research_agent_operation_receipts
BEGIN SELECT RAISE(ABORT,'research operation receipt is immutable'); END;

CREATE TRIGGER research_agent_model_step_output_immutable BEFORE UPDATE ON research_agent_model_step_outputs
BEGIN SELECT RAISE(ABORT,'research model output is immutable'); END;

CREATE TRIGGER research_agent_tool_identity_immutable
BEFORE UPDATE OF run_id,account_id,call_id,registry_version,tool_name,tool_version,effect,request_digest,started_at ON research_agent_tool_calls
BEGIN SELECT RAISE(ABORT,'research tool call identity is immutable'); END;

CREATE TRIGGER research_agent_tool_input_immutable
BEFORE UPDATE OF run_id,call_id,account_id,input_json ON research_agent_tool_private
BEGIN SELECT RAISE(ABORT,'research tool input identity is immutable'); END;

CREATE TRIGGER research_agent_tool_result_immutable
BEFORE UPDATE OF result_json ON research_agent_tool_private WHEN OLD.result_json IS NOT NULL
BEGIN SELECT RAISE(ABORT,'research tool result is immutable'); END;

CREATE TRIGGER personal_ocr_correction_insert AFTER INSERT ON personal_local_ocr_results
WHEN NEW.corrected_text IS NOT NULL
BEGIN INSERT OR IGNORE INTO personal_ocr_correction_dirty VALUES(NEW.rowid); END;

CREATE TRIGGER personal_ocr_correction_update AFTER UPDATE OF corrected_text,revision ON personal_local_ocr_results
BEGIN INSERT OR IGNORE INTO personal_ocr_correction_dirty VALUES(NEW.rowid); END;

CREATE TRIGGER personal_ocr_correction_delete AFTER DELETE ON personal_local_ocr_results
BEGIN
  DELETE FROM personal_ocr_correction_fts WHERE rowid=OLD.rowid;
  DELETE FROM personal_ocr_correction_search WHERE result_rowid=OLD.rowid;
  DELETE FROM personal_ocr_correction_dirty WHERE result_rowid=OLD.rowid;
END;

CREATE TRIGGER ai_model_providers_identity BEFORE UPDATE ON ai_model_providers
WHEN NEW.id!=OLD.id OR NEW.account_id!=OLD.account_id OR NEW.created_at!=OLD.created_at
BEGIN SELECT RAISE(ABORT,'model provider identity is immutable'); END;

CREATE TRIGGER ai_model_providers_retain BEFORE DELETE ON ai_model_providers
BEGIN SELECT RAISE(ABORT,'model providers require recoverable archival'); END;

CREATE TRIGGER ai_model_providers_limit BEFORE INSERT ON ai_model_providers
WHEN (SELECT count(*) FROM ai_model_providers WHERE account_id=NEW.account_id)>=100
BEGIN SELECT RAISE(ABORT,'model provider limit reached'); END;

CREATE TRIGGER research_agent_model_step_identity BEFORE UPDATE OF run_id,step_id,account_id,profile_id,profile_revision,credential_revision,
  approval_revision,lease_epoch,attempt_id,request_digest,codec_version,token_bound_revision,dialect,model_id,streaming,input_reservation,
  output_reservation,evidence_receipt_ids_json,started_at,deadline_at ON research_agent_model_steps
BEGIN SELECT RAISE(ABORT,'research model step identity is immutable'); END;

CREATE TRIGGER research_agent_model_step_terminal BEFORE UPDATE ON research_agent_model_steps
WHEN OLD.state NOT IN ('reserved','dispatched')
BEGIN SELECT RAISE(ABORT,'research model step outcome is immutable'); END;

CREATE TRIGGER research_agent_model_step_retain BEFORE DELETE ON research_agent_model_steps
BEGIN SELECT RAISE(ABORT,'research model step admission is retained'); END;

CREATE TRIGGER research_agent_native_continuity_origin BEFORE INSERT ON research_agent_native_continuity
WHEN NOT EXISTS (
  SELECT 1 FROM research_agent_model_steps AS step
  JOIN research_agent_model_step_outputs AS output USING(run_id,step_id,account_id)
  WHERE step.run_id=NEW.run_id AND step.step_id=NEW.step_id AND step.account_id=NEW.account_id AND step.state='completed'
    AND step.dialect IN ('google_gemini','openai_responses')
)
BEGIN SELECT RAISE(ABORT,'research native continuity requires completed origin'); END;

CREATE TRIGGER research_agent_native_continuity_bound BEFORE INSERT ON research_agent_native_continuity
WHEN (SELECT coalesce(sum(length(CAST(native_state AS BLOB))),0) FROM research_agent_native_continuity WHERE run_id=NEW.run_id)
  + length(CAST(NEW.native_state AS BLOB)) > 262144
BEGIN SELECT RAISE(ABORT,'research native continuity limit reached'); END;

CREATE TRIGGER research_agent_native_continuity_immutable BEFORE UPDATE ON research_agent_native_continuity
BEGIN SELECT RAISE(ABORT,'research native continuity is immutable'); END;

CREATE TRIGGER ai_gateway_profiles_identity BEFORE UPDATE ON ai_gateway_profiles
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.created_at != OLD.created_at
BEGIN SELECT RAISE(ABORT, 'AI profile identity is immutable'); END;

CREATE TRIGGER ai_gateway_profiles_retain BEFORE DELETE ON ai_gateway_profiles
BEGIN SELECT RAISE(ABORT, 'AI profiles require recoverable archival'); END;

CREATE TRIGGER ai_gateway_profiles_limit BEFORE INSERT ON ai_gateway_profiles
WHEN (SELECT count(*) FROM ai_gateway_profiles WHERE account_id = NEW.account_id) >= 100
BEGIN SELECT RAISE(ABORT, 'AI profile limit reached'); END;

CREATE TRIGGER ai_gateway_profile_provider_identity BEFORE UPDATE OF provider_id ON ai_gateway_profiles
WHEN NEW.provider_id!=OLD.provider_id BEGIN SELECT RAISE(ABORT,'model provider ownership is immutable'); END;

CREATE TRIGGER ai_gateway_probe_attempts_identity BEFORE UPDATE ON ai_gateway_probe_attempts
WHEN NEW.id != OLD.id OR NEW.account_id != OLD.account_id OR NEW.profile_id != OLD.profile_id OR NEW.capability != OLD.capability
  OR NEW.profile_revision != OLD.profile_revision OR NEW.credential_revision != OLD.credential_revision OR NEW.adapter_version != OLD.adapter_version
  OR NEW.thinking_control != OLD.thinking_control
  OR NEW.max_output_tokens != OLD.max_output_tokens OR NEW.quoted_at != OLD.quoted_at OR NEW.consent_expires_at != OLD.consent_expires_at
BEGIN SELECT RAISE(ABORT, 'AI probe consent scope is immutable'); END;

CREATE TRIGGER ai_gateway_probe_attempts_lifecycle BEFORE UPDATE ON ai_gateway_probe_attempts
WHEN NOT ((OLD.state = 'quoted' AND NEW.state = 'pending' AND OLD.thinking_control != 'legacy_unrecorded') OR (OLD.state = 'pending' AND NEW.state IN ('pending', 'completed', 'cancelled', 'stale', 'interrupted')))
  OR (OLD.consented_at IS NOT NULL AND (NEW.consented_at IS NOT OLD.consented_at OR NEW.deadline_at IS NOT OLD.deadline_at))
  OR (OLD.dispatched_at IS NOT NULL AND NEW.dispatched_at IS NOT OLD.dispatched_at)
BEGIN SELECT RAISE(ABORT, 'AI probe terminal receipts cannot be replayed'); END;

CREATE TRIGGER ai_gateway_probe_attempts_recorded_shape BEFORE INSERT ON ai_gateway_probe_attempts
WHEN NEW.thinking_control = 'legacy_unrecorded'
BEGIN SELECT RAISE(ABORT, 'new AI probes require a recorded thinking shape'); END;

CREATE TRIGGER ai_gateway_probe_attempts_limit BEFORE INSERT ON ai_gateway_probe_attempts
WHEN (SELECT count(*) FROM ai_gateway_probe_attempts WHERE account_id = NEW.account_id) >= 1024
  OR (NEW.state = 'quoted' AND (SELECT count(*) FROM ai_gateway_probe_attempts WHERE account_id = NEW.account_id AND state = 'quoted') >= 16)
BEGIN SELECT RAISE(ABORT, 'AI probe history limit reached'); END;

CREATE TRIGGER ai_gateway_probe_observation_insert BEFORE INSERT ON ai_gateway_capability_observations
WHEN NOT EXISTS (SELECT 1 FROM ai_gateway_probe_attempts a WHERE a.account_id = NEW.account_id AND a.profile_id = NEW.profile_id
  AND a.id = NEW.attempt_id AND a.capability = NEW.capability AND a.profile_revision = NEW.profile_revision
  AND a.credential_revision = NEW.credential_revision AND a.adapter_version = NEW.adapter_version AND a.thinking_control = NEW.thinking_control
  AND a.state = 'completed' AND a.outcome = NEW.status AND a.reason_code IS NEW.reason_code AND a.finished_at = NEW.checked_at AND a.proof_json IS NEW.proof_json)
BEGIN SELECT RAISE(ABORT, 'AI capability requires matching completed evidence'); END;

CREATE TRIGGER ai_gateway_probe_observation_update BEFORE UPDATE ON ai_gateway_capability_observations
WHEN NEW.account_id != OLD.account_id OR NEW.profile_id != OLD.profile_id OR NEW.capability != OLD.capability OR NEW.thinking_control != OLD.thinking_control
  OR NOT EXISTS (SELECT 1 FROM ai_gateway_probe_attempts a WHERE a.account_id = NEW.account_id AND a.profile_id = NEW.profile_id
    AND a.id = NEW.attempt_id AND a.capability = NEW.capability AND a.profile_revision = NEW.profile_revision
    AND a.credential_revision = NEW.credential_revision AND a.adapter_version = NEW.adapter_version AND a.thinking_control = NEW.thinking_control
    AND a.state = 'completed' AND a.outcome = NEW.status AND a.reason_code IS NEW.reason_code AND a.finished_at = NEW.checked_at AND a.proof_json IS NEW.proof_json)
BEGIN SELECT RAISE(ABORT, 'AI capability requires matching completed evidence'); END;
