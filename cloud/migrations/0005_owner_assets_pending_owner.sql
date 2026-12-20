-- A12: index pending asset uploads per owner so presign quota checks do not
-- scan every committed asset for the owner or every tenant's pending rows.
CREATE INDEX owner_assets_pending_owner ON owner_assets (owner_id, expires_at) WHERE status = 'pending';
