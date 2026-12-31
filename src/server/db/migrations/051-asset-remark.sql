-- Add a free-text remark column to course assets. Executed only when the
-- existing assets table has no remark column (see asset-store.ts), so it is
-- safe to run on every startup.
ALTER TABLE assets ADD COLUMN remark TEXT NOT NULL DEFAULT '';
