-- Personal Glossary, Bi-Directional Scholarly Links, Citation Network Edges,
-- and Ancient Book Transcription / TEI XML Proofreading Records (ADR-014 private per-account).

CREATE TABLE personal_glossary_terms (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  project_id TEXT REFERENCES research_projects(id) ON DELETE RESTRICT,
  term TEXT NOT NULL CHECK(length(term) BETWEEN 1 AND 240),
  normalized_term TEXT NOT NULL CHECK(length(normalized_term) BETWEEN 1 AND 240),
  variants_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(variants_json) AND length(variants_json) <= 8192),
  translations_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(translations_json) AND length(translations_json) <= 8192),
  definition TEXT NOT NULL DEFAULT '' CHECK(length(definition) <= 8000),
  usage_notes TEXT NOT NULL DEFAULT '' CHECK(length(usage_notes) <= 8000),
  source_refs_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_refs_json) AND length(source_refs_json) <= 16384),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_personal_glossary_acc
  ON personal_glossary_terms(account_id, project_id, normalized_term) WHERE archived_at IS NULL;

CREATE TABLE scholarly_links (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  project_id TEXT REFERENCES research_projects(id) ON DELETE RESTRICT,
  from_kind TEXT NOT NULL CHECK(from_kind IN ('holding','page_note','evidence_card','manuscript','glossary_term','project_memory','transcription','history_entity','argument_claim')),
  from_id TEXT NOT NULL CHECK(length(from_id) BETWEEN 1 AND 128),
  to_kind TEXT NOT NULL CHECK(to_kind IN ('holding','page_note','evidence_card','manuscript','glossary_term','project_memory','transcription','history_entity','argument_claim')),
  to_id TEXT NOT NULL CHECK(length(to_id) BETWEEN 1 AND 128),
  link_type TEXT NOT NULL DEFAULT 'relates' CHECK(link_type IN ('cites','supports','contradicts','relates','defines','transcribes','refines')),
  label TEXT NOT NULL DEFAULT '' CHECK(length(label) <= 240),
  excerpt TEXT NOT NULL DEFAULT '' CHECK(length(excerpt) <= 2000),
  created_at TEXT NOT NULL,
  UNIQUE(account_id, from_kind, from_id, to_kind, to_id, link_type)
) STRICT;

CREATE INDEX idx_scholarly_links_from ON scholarly_links(account_id, from_kind, from_id);
CREATE INDEX idx_scholarly_links_to ON scholarly_links(account_id, to_kind, to_id);
CREATE INDEX idx_scholarly_links_project ON scholarly_links(account_id, project_id);

CREATE TABLE citation_network_edges (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  project_id TEXT REFERENCES research_projects(id) ON DELETE RESTRICT,
  citing_key TEXT NOT NULL CHECK(length(citing_key) BETWEEN 1 AND 240),
  citing_title TEXT NOT NULL CHECK(length(citing_title) BETWEEN 1 AND 400),
  citing_year INTEGER,
  cited_key TEXT NOT NULL CHECK(length(cited_key) BETWEEN 1 AND 240),
  cited_title TEXT NOT NULL CHECK(length(cited_title) BETWEEN 1 AND 400),
  cited_year INTEGER,
  relation_kind TEXT NOT NULL DEFAULT 'cites' CHECK(relation_kind IN ('cites','co_cited','bibliographic_coupling','manuscript_footnote','responds_to')),
  source_origin TEXT NOT NULL DEFAULT 'manual' CHECK(source_origin IN ('local_manuscript','project_bibliography','external_api','manual')),
  weight REAL NOT NULL DEFAULT 1.0 CHECK(weight > 0.0),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(metadata_json) AND length(metadata_json) <= 8192),
  created_at TEXT NOT NULL,
  UNIQUE(account_id, project_id, citing_key, cited_key, relation_kind)
) STRICT;

CREATE INDEX idx_citation_network_acc ON citation_network_edges(account_id, project_id);

CREATE TABLE classical_transcriptions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  project_id TEXT REFERENCES research_projects(id) ON DELETE RESTRICT,
  library_id TEXT,
  file_id TEXT,
  source_id TEXT,
  physical_page INTEGER CHECK(physical_page IS NULL OR physical_page >= 1),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 300),
  base_text TEXT NOT NULL DEFAULT '' CHECK(length(base_text) <= 262144),
  punctuated_text TEXT NOT NULL DEFAULT '' CHECK(length(punctuated_text) <= 262144),
  collation_notes_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(collation_notes_json) AND length(collation_notes_json) <= 131072),
  tei_xml TEXT NOT NULL DEFAULT '' CHECK(length(tei_xml) <= 524288),
  layout_direction TEXT NOT NULL DEFAULT 'vertical' CHECK(layout_direction IN ('vertical','horizontal')),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','proofread','verified')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_classical_transcriptions_acc
  ON classical_transcriptions(account_id, project_id, updated_at DESC) WHERE archived_at IS NULL;
