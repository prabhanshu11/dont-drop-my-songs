// One read-only query for the playlist agent, in its own short-lived process, so a runaway query
// (a recursive CTE, a huge cross join) can never block or crash the server: the parent kills this
// process at its deadline (database.js agentQuery).
//   node agent-sql.js <db path> <row limit>    SQL on stdin; prints JSON on stdout
// Guards here: read-only connection, SQLite heap capped, the query wrapped as
// SELECT * FROM (<q>) LIMIT <limit + 1>, rows pulled one at a time with a counter and a deadline.
const { DatabaseSync } = require('node:sqlite');

const [dbPath, lim] = process.argv.slice(2);
const limit = Math.max(1, Math.min(Number(lim) || 300, 5000));
const deadline = Date.now() + Number(process.env.SONGS_AGENT_SQL_ROWS_MS || 5000);
let sql = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { sql += d; });
process.stdin.on('end', () => {
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA hard_heap_limit = 268435456');                  // 256 MB for SQLite itself
    const rows = [];
    let stopped = false;
    for (const r of db.prepare(`SELECT * FROM (\n${sql}\n) LIMIT ${limit + 1}`).iterate()) {
      rows.push(r);
      if (Date.now() > deadline) { stopped = true; break; }
    }
    process.stdout.write(JSON.stringify({ rows: rows.slice(0, limit), total_rows: Math.min(rows.length, limit), truncated: rows.length > limit || stopped }));
  } catch (e) {
    process.stdout.write(JSON.stringify({ error: String(e.message || e).slice(0, 500) }));
    process.exitCode = 1;
  }
});
