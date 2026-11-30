-- D-062, owner 30.11: «підготовка перед видачею» and «чистка» are the same thing — only the cleaning
-- time after return stays. The buffer before hand-over becomes 0 (the field is no longer shown).
-- Data only, no schema change; idempotent; no row = nothing to do (an unset value already counts as 0).
UPDATE "BusinessSettings"
SET "data" = jsonb_set("data", '{buffers}', COALESCE("data"->'buffers', '{}'::jsonb) || '{"beforeHours": 0}'::jsonb)
WHERE "id" = 1;
