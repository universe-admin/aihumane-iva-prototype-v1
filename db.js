// Optional Postgres + Redis backends for the enterprise workflow.
//
// Zero-config default: with DATABASE_URL / REDIS_URL unset the app keeps the
// JSON task file and signed-cookie sessions (local dev, quick demo) - it
// starts and works with no services at all. When the URLs are set (on the
// Lightsail box they point at Postgres and Redis containers on the same
// instance), users + tasks live in Postgres and sessions in Redis. Existing
// tasks.json data is imported into Postgres on first boot. Any connection
// failure leaves the file/cookie path live, so a database hiccup never
// takes the app down.

async function initBackends() {
  let pgPool = null;
  let redisClient = null;

  if (process.env.DATABASE_URL) {
    try {
      const { Pool } = require('pg');
      pgPool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4, connectionTimeoutMillis: 4000 });
      await pgPool.query(`CREATE TABLE IF NOT EXISTS users (
        email text PRIMARY KEY,
        name text,
        role text,
        demo boolean DEFAULT false,
        created_at timestamptz DEFAULT now(),
        last_signin_at timestamptz
      )`);
      await pgPool.query(`CREATE TABLE IF NOT EXISTS tasks (
        id text PRIMARY KEY,
        ticket_id text,
        title text,
        status text,
        assignee_email text,
        created_by text,
        data jsonb,
        created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now()
      )`);
      console.log('Postgres connected: users + tasks tables ready.');
    } catch (err) {
      console.warn('DATABASE_URL set but Postgres unusable; staying on the file store:', err.message);
      pgPool = null;
    }
  }

  if (process.env.REDIS_URL) {
    try {
      const { createClient } = require('redis');
      redisClient = createClient({ url: process.env.REDIS_URL });
      redisClient.on('error', (e) => console.warn('redis error:', e.message));
      await redisClient.connect();
      console.log('Redis connected: sessions stored there.');
    } catch (err) {
      console.warn('REDIS_URL set but Redis unusable; staying on cookie sessions:', err.message);
      redisClient = null;
    }
  }

  return { pgPool, redisClient };
}

module.exports = { initBackends };
