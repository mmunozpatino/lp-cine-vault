// The mailbox's database: a SQLite file in the data folder (bot.db), with the same tables as the
// Cloudflare one (worker/schema.sql, which only adds what is missing, so it runs on every start). The mailbox code
// only uses prepare(sql).bind(...).first() / .all() / .run(), and that is what this offers, D1-style.
// It holds requests, titles and Telegram chat ids, never keys.

/** The D1-style database over a node:sqlite DatabaseSync. */
export function d1Adapter(db) {
  // D1 takes booleans and undefined; node:sqlite doesn't.
  const clean = (args) => args.map((v) => (typeof v === 'boolean' ? Number(v) : v === undefined ? null : v));
  return {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind: (...values) => {
          args = clean(values);
          return stmt;
        },
        first: async (column) => {
          const row = db.prepare(sql).get(...args) ?? null;
          return column ? (row?.[column] ?? null) : row;
        },
        all: async () => ({ success: true, results: db.prepare(sql).all(...args), meta: {} }),
        run: async () => {
          const result = db.prepare(sql).run(...args);
          return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
        },
      };
      return stmt;
    },
  };
}

/** Opens (or creates) the database file and brings its tables up to date. node:sqlite is loaded only here, when the bot starts. */
export async function openLocalDb(file, schema) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(schema);
  return { d1: d1Adapter(db), close: () => db.close() };
}
