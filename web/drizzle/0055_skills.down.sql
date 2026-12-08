-- Down for 0055_skills.sql. drizzle-kit has no down runner, so this file is run by hand (psql) and its
-- journal row removed with it. Dropping these loses every skill a person uploaded in Settings → Skills.
DROP TABLE IF EXISTS "skill_files";
DROP TABLE IF EXISTS "skills";
