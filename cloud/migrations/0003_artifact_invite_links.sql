-- A3: an email invite's link can be copied again by the artifact's owner, so
-- its token is kept encrypted (AES-256-GCM under ARTIFACT_TOKEN_KEY) beside
-- the hash it is looked up by. Never stored in the clear.
ALTER TABLE artifact_email_invites ADD COLUMN token_ciphertext TEXT;
