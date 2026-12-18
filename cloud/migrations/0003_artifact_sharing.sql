ALTER TABLE persons ADD COLUMN verified_email TEXT;

CREATE INDEX artifact_email_invites_inviter ON artifact_email_invites (invited_by, created_at);
CREATE INDEX artifact_access_requests_requester ON artifact_access_requests (requester_person_id, created_at);
