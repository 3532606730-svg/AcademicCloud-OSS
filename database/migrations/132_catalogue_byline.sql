-- A byline can contain many names whose boundaries cannot safely be inferred.
-- Keep the original text without changing person authorities or contributor IDs.
CREATE TABLE scholarly_bibliographic_contributors_next (
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128 AND id NOT GLOB '*[^A-Za-z0-9_-]*'),
  record_id TEXT NOT NULL,
  owner_domain_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position BETWEEN 0 AND 63),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 8192 AND label = trim(label)),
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

INSERT INTO scholarly_bibliographic_contributors_next
  SELECT * FROM scholarly_bibliographic_contributors;

DROP TRIGGER scholarly_bibliographic_field_authority_scope_guard_insert;
DROP TABLE scholarly_bibliographic_contributors;
ALTER TABLE scholarly_bibliographic_contributors_next RENAME TO scholarly_bibliographic_contributors;

CREATE INDEX scholarly_bibliographic_contributors_search_index
  ON scholarly_bibliographic_contributors(owner_domain_id, label, role, record_id);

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
