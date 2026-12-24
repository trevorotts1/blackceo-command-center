BEGIN;
CREATE TABLE IF NOT EXISTS installations (
 id text PRIMARY KEY, scope jsonb NOT NULL, business text NOT NULL, owner_hash text NOT NULL,
 release_hash text NOT NULL, media_hash text NOT NULL, key_box text NOT NULL, key_hash text UNIQUE NOT NULL,
 epoch bigint NOT NULL DEFAULT 1, active boolean NOT NULL DEFAULT true,
 CHECK(id=scope->>'installationId' AND scope ?& ARRAY['installationId','tenantId','companyId','locationId','workspaceId','origin','permissionRevision'])
);
CREATE UNIQUE INDEX IF NOT EXISTS one_cc ON installations ((scope->>'origin'));
CREATE UNIQUE INDEX IF NOT EXISTS one_tenant ON installations ((scope->>'tenantId'));
CREATE UNIQUE INDEX IF NOT EXISTS one_location ON installations ((scope->>'locationId'));
CREATE TABLE IF NOT EXISTS requests (
 installation text REFERENCES installations, nonce text, expires timestamptz NOT NULL,
 PRIMARY KEY(installation,nonce)
);
CREATE TABLE IF NOT EXISTS launches (
 code_hash text PRIMARY KEY, installation text NOT NULL REFERENCES installations, epoch bigint NOT NULL,
 sealed text NOT NULL, expires timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
 token_hash text PRIMARY KEY, installation text NOT NULL REFERENCES installations, epoch bigint NOT NULL,
 tab_hash text NOT NULL, sealed text NOT NULL, expires timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS upload_parts (
 session text REFERENCES sessions ON DELETE CASCADE, upload uuid, part smallint CHECK(part BETWEEN 0 AND 4),
 sealed text NOT NULL, expires timestamptz NOT NULL, PRIMARY KEY(session,upload,part)
);
CREATE TABLE IF NOT EXISTS campaign_history (
 installation text REFERENCES installations, campaign uuid, revision bigint, content_hash text,
 snapshot text NOT NULL, recorded timestamptz DEFAULT now(),
 PRIMARY KEY(installation,campaign,revision,content_hash)
);
CREATE TABLE IF NOT EXISTS operations (
 installation text REFERENCES installations, op uuid, action text NOT NULL, request_hash text NOT NULL,
 created timestamptz DEFAULT now(), status int, receipt text, PRIMARY KEY(installation,op)
);
CREATE TABLE IF NOT EXISTS pages (
 installation text REFERENCES installations, run uuid, input_hash text NOT NULL, fragment text NOT NULL,
 created timestamptz DEFAULT now(), PRIMARY KEY (installation,run)
);
-- Shared approved guide release. Only operators can insert, never the application.
CREATE TABLE IF NOT EXISTS guide_libraries (
 location_id text NOT NULL, index_hash text NOT NULL CHECK(index_hash ~ '^[a-f0-9]{64}$'),
 index_bytes bytea NOT NULL CHECK(octet_length(index_bytes) BETWEEN 1 AND 2097152),
 receipt jsonb NOT NULL CHECK(receipt ? 'locationId' AND receipt->>'locationId'=location_id),
 PRIMARY KEY(location_id,index_hash)
);
CREATE TABLE IF NOT EXISTS guide_sidecars (
 location_id text NOT NULL, index_hash text NOT NULL, name text NOT NULL CHECK(name ~ '^[a-z]+[.](jpg|vtt)$'),
 content bytea NOT NULL CHECK(octet_length(content) BETWEEN 1 AND 8388608),
 PRIMARY KEY(location_id,index_hash,name),
 FOREIGN KEY(location_id,index_hash) REFERENCES guide_libraries(location_id,index_hash)
);
REVOKE ALL ON guide_libraries,guide_sidecars FROM PUBLIC;
CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires);
CREATE INDEX IF NOT EXISTS launch_expiry ON launches(expires);
CREATE INDEX IF NOT EXISTS request_expiry ON requests(expires);
CREATE INDEX IF NOT EXISTS part_expiry ON upload_parts(expires);
REVOKE ALL ON installations,requests,launches,sessions,upload_parts,campaign_history,operations,pages FROM PUBLIC;
COMMIT;
