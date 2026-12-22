-- Only entries explicitly attributed to the draft account (in shared
-- versions, the edition owner). Never derive membership from file metadata.
ALTER TABLE research_manuscripts ADD COLUMN authored_review_json TEXT
  CHECK(authored_review_json IS NULL OR (json_valid(authored_review_json)
    AND json_type(authored_review_json,'$.comments') IS 'array'
    AND json_type(authored_review_json,'$.revisions') IS 'array'));
ALTER TABLE research_manuscript_revisions ADD COLUMN authored_review_json TEXT
  CHECK(authored_review_json IS NULL OR (json_valid(authored_review_json)
    AND json_type(authored_review_json,'$.comments') IS 'array'
    AND json_type(authored_review_json,'$.revisions') IS 'array'));
ALTER TABLE shared_manuscript_revisions ADD COLUMN authored_review_json TEXT
  CHECK(authored_review_json IS NULL OR (json_valid(authored_review_json)
    AND json_type(authored_review_json,'$.comments') IS 'array'
    AND json_type(authored_review_json,'$.revisions') IS 'array'));
