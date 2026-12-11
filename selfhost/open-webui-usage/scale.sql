-- Copies a seeded Open WebUI database until it holds about :users people, for the importer's scale run.
--
--   psql "$DATABASE_URL" -v users=50000 -f scale.sql
--
-- Every person seed.py made is copied whole, with what they own: their chats (with their message rows), tags,
-- folders, uploaded files, memories and notes. A copy gets new ids derived from the original id and the copy
-- number, its own email, and the file ids its messages carry are rewritten to its own copies of those files, so
-- each copy is a person the importer has to resolve and write on their own. Shared-link snapshots are not
-- copied, and a copied chat is not shared: share ids are unique, and the importer does not read shares.
-- Columns are carried generically (jsonb_populate_record), so a column Open WebUI adds is copied as it is.
\set ON_ERROR_STOP on
SELECT set_config('scale.users', :'users', false);

BEGIN;

CREATE TEMP TABLE seed_user ON COMMIT DROP AS SELECT id FROM "user";
CREATE TEMP TABLE seed_file ON COMMIT DROP AS SELECT id FROM file;
CREATE TEMP TABLE copy_no ON COMMIT DROP AS
	SELECT g FROM generate_series(1, greatest(0, ceil(current_setting('scale.users')::numeric / (SELECT count(*) FROM seed_user))::int - 1)) g;

CREATE FUNCTION pg_temp.nid(old text, g int) RETURNS text LANGUAGE sql IMMUTABLE AS
	$$ SELECT CASE WHEN old IS NULL THEN NULL ELSE md5(old || ':' || g)::uuid::text END $$;

-- The text of a JSON column with every seeded file id replaced by copy g's id for that file.
CREATE FUNCTION pg_temp.remap_files(doc text, g int) RETURNS text LANGUAGE plpgsql AS $$
DECLARE f text;
BEGIN
	IF doc IS NULL THEN RETURN NULL; END IF;
	FOR f IN SELECT id FROM seed_file LOOP
		doc := replace(doc, f, pg_temp.nid(f, g));
	END LOOP;
	RETURN doc;
END $$;

INSERT INTO "user"
SELECT (jsonb_populate_record(NULL::"user", to_jsonb(s) || jsonb_build_object(
	'id', pg_temp.nid(s.id, c.g),
	'email', 'scale' || c.g || '-' || s.email,
	'role', 'user',
	'username', CASE WHEN to_jsonb(s) ->> 'username' IS NULL THEN NULL ELSE 'scale' || c.g || '-' || (to_jsonb(s) ->> 'username') END,
	'api_key', NULL,
	'oauth_sub', NULL
))).*
FROM "user" s CROSS JOIN copy_no c;

INSERT INTO folder
SELECT (jsonb_populate_record(NULL::folder, to_jsonb(s) || jsonb_build_object(
	'id', pg_temp.nid(s.id, c.g), 'user_id', pg_temp.nid(s.user_id, c.g), 'parent_id', pg_temp.nid(s.parent_id, c.g)
))).*
FROM folder s CROSS JOIN copy_no c WHERE s.user_id IN (SELECT id FROM seed_user);

INSERT INTO file
SELECT (jsonb_populate_record(NULL::file, to_jsonb(s) || jsonb_build_object(
	'id', pg_temp.nid(s.id, c.g), 'user_id', pg_temp.nid(s.user_id, c.g)
))).*
FROM file s CROSS JOIN copy_no c;

INSERT INTO chat
SELECT (jsonb_populate_record(NULL::chat, to_jsonb(s) || jsonb_build_object(
	'id', pg_temp.nid(s.id, c.g),
	'user_id', pg_temp.nid(s.user_id, c.g),
	'folder_id', pg_temp.nid(s.folder_id, c.g),
	'share_id', NULL,
	'chat', pg_temp.remap_files(s.chat::text, c.g)::jsonb
))).*
FROM chat s CROSS JOIN copy_no c WHERE s.user_id IN (SELECT id FROM seed_user);

-- A message row's id is `{chat_id}-{message_id}`; the copy keeps the message id under its chat's new id.
INSERT INTO chat_message
SELECT (jsonb_populate_record(NULL::chat_message, to_jsonb(s) || jsonb_build_object(
	'id', pg_temp.nid(s.chat_id, c.g) || substr(s.id, length(s.chat_id) + 1),
	'chat_id', pg_temp.nid(s.chat_id, c.g),
	'user_id', pg_temp.nid(s.user_id, c.g),
	'files', pg_temp.remap_files(to_jsonb(s) ->> 'files', c.g)::jsonb
))).*
FROM chat_message s CROSS JOIN copy_no c WHERE s.user_id IN (SELECT id FROM seed_user);

INSERT INTO tag
SELECT (jsonb_populate_record(NULL::tag, to_jsonb(s) || jsonb_build_object('user_id', pg_temp.nid(s.user_id, c.g)))).*
FROM tag s CROSS JOIN copy_no c WHERE s.user_id IN (SELECT id FROM seed_user);

INSERT INTO memory
SELECT (jsonb_populate_record(NULL::memory, to_jsonb(s) || jsonb_build_object(
	'id', pg_temp.nid(s.id, c.g), 'user_id', pg_temp.nid(s.user_id, c.g)
))).*
FROM memory s CROSS JOIN copy_no c;

INSERT INTO note
SELECT (jsonb_populate_record(NULL::note, to_jsonb(s) || jsonb_build_object(
	'id', pg_temp.nid(s.id, c.g), 'user_id', pg_temp.nid(s.user_id, c.g)
))).*
FROM note s CROSS JOIN copy_no c;

COMMIT;

ANALYZE;
SELECT 'user' AS "table", count(*) FROM "user"
UNION ALL SELECT 'chat', count(*) FROM chat
UNION ALL SELECT 'chat_message', count(*) FROM chat_message
UNION ALL SELECT 'file', count(*) FROM file
UNION ALL SELECT 'tag', count(*) FROM tag
UNION ALL SELECT 'folder', count(*) FROM folder
UNION ALL SELECT 'memory', count(*) FROM memory
UNION ALL SELECT 'note', count(*) FROM note;
