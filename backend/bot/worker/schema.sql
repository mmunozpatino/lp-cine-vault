CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tmdb_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  chat_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- A movie can only wait in the queue once; it can be asked for again later.
CREATE UNIQUE INDEX IF NOT EXISTS requests_one_pending
  ON requests (tmdb_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Latest status sent by the home PC; the id check keeps it to a single row.
CREATE TABLE IF NOT EXISTS status_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL,
  received_at TEXT NOT NULL
);

-- Requests where the user asked for no automatic subtitles. A table of its own because SQLite has no
-- ADD COLUMN IF NOT EXISTS, and this file must stay safe to run again. kind is 'movie' or 'series'.
CREATE TABLE IF NOT EXISTS no_subtitles (
  kind TEXT NOT NULL,
  request_id INTEGER NOT NULL,
  PRIMARY KEY (kind, request_id)
);

-- Movie requests that must have Latin American Spanish audio (Radarr profile "1080 Latino").
CREATE TABLE IF NOT EXISTS latino_audio (
  request_id INTEGER PRIMARY KEY
);

-- Same for series (Sonarr profile "1080 Latino"). Apart because series ids can match movie ids.
CREATE TABLE IF NOT EXISTS series_latino_audio (
  request_id INTEGER PRIMARY KEY
);

-- Commands from Telegram for the home PC, such as turning a service off.
CREATE TABLE IF NOT EXISTS service_commands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service TEXT NOT NULL,
  action TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);

-- Movies and series to remove, for the home PC. target_id is Radarr's or Sonarr's number for it.
CREATE TABLE IF NOT EXISTS cancel_commands (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  chat_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);

-- Series have their own table: TMDB TV ids can match movie ids. `seasons` is 'all' or one season number.
CREATE TABLE IF NOT EXISTS series_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tmdb_id INTEGER NOT NULL,
  tvdb_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  seasons TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  detail TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS series_requests_one_pending
  ON series_requests (tmdb_id, seasons) WHERE status = 'pending';
