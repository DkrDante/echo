-- Run this migration BEFORE prisma migrate deploy
-- File: migrations/000_postgis_hotspots_setup.sql

-- 1. Enable PostGIS
CREATE EXTENSION IF NOT EXISTS postgis;

-- 2. After prisma creates the Incident table, add the geography column
--    (Prisma will create lat/lng floats; we add the real spatial column)
ALTER TABLE "Incident"
  ADD COLUMN IF NOT EXISTS location geography(Point, 4326);

-- 3. Populate location from lat/lng on insert via trigger
CREATE OR REPLACE FUNCTION sync_incident_location()
RETURNS TRIGGER AS $$
BEGIN
  NEW.location := ST_SetSRID(ST_MakePoint(NEW.lng, NEW.lat), 4326)::geography;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS incident_location_sync ON "Incident";
CREATE TRIGGER incident_location_sync
  BEFORE INSERT OR UPDATE OF lat, lng
  ON "Incident"
  FOR EACH ROW EXECUTE FUNCTION sync_incident_location();

-- 4. Spatial index for fast radius queries
CREATE INDEX IF NOT EXISTS idx_incident_location
  ON "Incident" USING GIST (location);

-- 5. Index on expiry + status for the clustering query
CREATE INDEX IF NOT EXISTS idx_incident_active
  ON "Incident" (status, "expiresAt")
  WHERE status != 'EXPIRED';
