-- Run after schema.sql as the database owner. Supply a dedicated login that inherits ats_runtime.
BEGIN;
CREATE ROLE ats_runtime NOLOGIN;
GRANT USAGE ON SCHEMA public TO ats_runtime;
GRANT SELECT ON installations,guide_libraries,guide_sidecars TO ats_runtime;
GRANT SELECT, INSERT, DELETE ON requests,launches,sessions,upload_parts TO ats_runtime;
GRANT UPDATE(sealed,expires) ON upload_parts TO ats_runtime;
-- SELECT FOR UPDATE requires update privilege on at least one column.
GRANT UPDATE(expires) ON sessions TO ats_runtime;
GRANT SELECT, INSERT ON campaign_history,pages,operations TO ats_runtime;
GRANT UPDATE(status,receipt) ON operations TO ats_runtime;
COMMIT;
