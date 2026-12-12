-- A3: sharing.
--
-- persons.verified_email is the address WorkOS verified for a person. Only
-- the Worker writes it, from a WorkOS answer (sharing by email, accepting an
-- invite, asking for access); never from the x-bridge-profile hint that fills
-- persons.email. The share dialog shows it so an owner sees who a grant or a
-- request really belongs to.
ALTER TABLE persons ADD COLUMN verified_email TEXT;

-- Invite and access request rate limits count a person's recent rows.
CREATE INDEX artifact_email_invites_inviter ON artifact_email_invites (invited_by, created_at);
CREATE INDEX artifact_access_requests_requester ON artifact_access_requests (requester_person_id, created_at);
