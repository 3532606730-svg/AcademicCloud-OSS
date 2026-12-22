-- Membership and messages are shared by discussion types. The direct-pair record supplies the one-to-one admission rule.
CREATE TABLE member_discussions (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, created_by TEXT NOT NULL REFERENCES accounts(id), created_at TEXT NOT NULL,
  closed_at TEXT, closed_by TEXT REFERENCES accounts(id), CHECK((closed_at IS NULL)=(closed_by IS NULL))
) STRICT;
CREATE TABLE discussion_members (
  discussion_id TEXT NOT NULL REFERENCES member_discussions(id), account_id TEXT NOT NULL REFERENCES accounts(id),
  joined_at TEXT NOT NULL, left_at TEXT, PRIMARY KEY(discussion_id,account_id)
) STRICT;
CREATE INDEX discussions_by_member ON discussion_members(account_id,discussion_id);
CREATE TABLE direct_discussion_pairs (
  discussion_id TEXT PRIMARY KEY REFERENCES member_discussions(id), first_id TEXT NOT NULL, second_id TEXT NOT NULL,
  CHECK(first_id<second_id), FOREIGN KEY(discussion_id,first_id) REFERENCES discussion_members(discussion_id,account_id),
  FOREIGN KEY(discussion_id,second_id) REFERENCES discussion_members(discussion_id,account_id)
) STRICT;
CREATE INDEX direct_discussion_history ON direct_discussion_pairs(first_id,second_id);
CREATE TABLE discussion_start_receipts (
  actor_id TEXT NOT NULL, request_id TEXT NOT NULL, discussion_id TEXT NOT NULL, PRIMARY KEY(actor_id,request_id),
  FOREIGN KEY(discussion_id,actor_id) REFERENCES discussion_members(discussion_id,account_id)
) STRICT;
CREATE TABLE discussion_messages (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, discussion_id TEXT NOT NULL, author_id TEXT NOT NULL,
  request_id TEXT NOT NULL, body TEXT, sent_at TEXT NOT NULL, withdrawn_at TEXT, UNIQUE(author_id,request_id),
  CHECK((withdrawn_at IS NULL AND body IS NOT NULL AND length(body) BETWEEN 1 AND 2000) OR (withdrawn_at IS NOT NULL AND body IS NULL)),
  FOREIGN KEY(discussion_id,author_id) REFERENCES discussion_members(discussion_id,account_id)
) STRICT;
CREATE INDEX discussion_message_history ON discussion_messages(discussion_id,seq DESC);
CREATE TRIGGER keep_closed_member_discussions BEFORE UPDATE ON member_discussions WHEN OLD.closed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'closed discussion is immutable'); END;
CREATE TRIGGER end_membership_on_discussion_close AFTER UPDATE OF closed_at ON member_discussions
WHEN OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL BEGIN
  UPDATE discussion_members SET left_at=NEW.closed_at WHERE discussion_id=NEW.id AND left_at IS NULL;
END;
CREATE TRIGGER close_direct_discussions_for_inactive_member AFTER UPDATE OF state,archived_at ON accounts
WHEN NEW.state<>'active' OR NEW.archived_at IS NOT NULL BEGIN
  UPDATE member_discussions SET closed_by=NEW.id,closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE closed_at IS NULL AND id IN
    (SELECT discussion_id FROM direct_discussion_pairs WHERE first_id=NEW.id OR second_id=NEW.id);
END;
