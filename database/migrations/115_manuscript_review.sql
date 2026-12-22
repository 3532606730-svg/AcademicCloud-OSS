-- Edition IDs identify manuscript discussions. Membership in a discussion is
-- attribution only. Admission always comes from the live edition grant.
ALTER TABLE shared_manuscript_editions ADD COLUMN review_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shared_manuscript_suggestions ADD COLUMN message_id TEXT REFERENCES discussion_messages(id);
ALTER TABLE shared_manuscript_suggestions ADD COLUMN parent_id TEXT REFERENCES shared_manuscript_suggestions(id);
ALTER TABLE shared_manuscript_suggestions ADD COLUMN origin TEXT NOT NULL DEFAULT 'member' CHECK(origin IN ('member','agent'));
ALTER TABLE shared_manuscript_suggestions ADD COLUMN anchor_json TEXT CHECK(json_valid(anchor_json) OR anchor_json IS NULL);
ALTER TABLE shared_manuscript_suggestions ADD COLUMN live_anchor_json TEXT CHECK(json_valid(live_anchor_json) OR live_anchor_json IS NULL);
ALTER TABLE shared_manuscript_suggestions ADD COLUMN decisions_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(decisions_json));
CREATE INDEX manuscript_thread_replies ON shared_manuscript_suggestions(parent_id, created_at);
CREATE TABLE discussion_message_mentions (
  message_id TEXT NOT NULL REFERENCES discussion_messages(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  PRIMARY KEY(message_id,account_id)
) STRICT;
CREATE INDEX discussion_mentions_by_member ON discussion_message_mentions(account_id,message_id);

CREATE TRIGGER manuscript_review_added AFTER INSERT ON shared_manuscript_suggestions BEGIN
  UPDATE shared_manuscript_editions SET review_version=review_version+1 WHERE id=NEW.edition_id;
END;
CREATE TRIGGER manuscript_review_changed AFTER UPDATE OF status ON shared_manuscript_suggestions BEGIN
  UPDATE shared_manuscript_editions SET review_version=review_version+1 WHERE id=NEW.edition_id;
END;
