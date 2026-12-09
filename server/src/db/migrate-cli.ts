import { loadEnv } from '../config/env.js';
import { createPool } from './pool.js';
import { migratePool } from './migrate.js';

const env = loadEnv();
const pool = createPool(env);
try {
  const ran = await migratePool(pool);
  console.log(ran.length ? `Applied migrations: ${ran.join(', ')}` : 'Database is up to date.');
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
