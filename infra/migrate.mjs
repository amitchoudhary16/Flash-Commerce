import { execFileSync } from 'node:child_process';
import pg from 'pg';

const services = ['auth', 'product', 'checkout', 'inventory'];
const legacySchemas = ['auth', 'product', 'checkout', 'inventory'];
const baseline = '202612230001_service_baseline';

function prisma(config, url, ...args) {
  execFileSync('node_modules/.bin/prisma', ['migrate', ...args, '--config', config], {
    stdio: 'inherit', env: { ...process.env, MIGRATION_DATABASE_URL: url, INVENTORY_MIGRATION_URL: url }
  });
}

for (const name of services) {
  if (process.env.NATIVE_COMMERCE_ONLY === '1' && name === 'inventory') continue;
  const target = new URL(process.env.MIGRATION_DATABASE_URL || 'postgresql://fc_migrator@postgres:5432');
  if (!process.env.MIGRATION_DATABASE_URL) {
    target.password = process.env.MIGRATION_PASSWORD;
    target.hostname = process.env.PGHOST || 'postgres';
    target.port = process.env.PGPORT || '5432';
  }
  target.pathname = '/flash_' + name + (process.env.MIGRATE_TEST_DATABASES === '1' ? '_test' : '');
  const db = new pg.Client({ connectionString: target.href });
  await db.connect();
  try {
    const config = 'backend/' + name + '/prisma.config.js';
    const inventory = name === 'inventory';
    const legacy = (await db.query("SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS present")).rows[0].present;
    if (!inventory && legacy) {
      const { rows } = await db.query("SELECT migration_name FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL");
      if (rows.some(row => row.migration_name === '202612210001_foundation')) {
        // Finish the old history first, then baseline the new service ledger.
        prisma('prisma.config.js', target.href, 'deploy');
        const owned = new URL(target);
        owned.searchParams.set('schema', name);
        const { rows: ledger } = await db.query('SELECT to_regclass($1) AS ledger', [name + '._prisma_migrations']);
        if (!ledger[0].ledger) prisma(config, owned.href, 'resolve', '--applied', baseline);
      }
    }
    if (!inventory) target.searchParams.set('schema', name);
    prisma(config, target.href, 'deploy');
    if (inventory) {
      await db.query('GRANT SELECT, INSERT, UPDATE ON "Stock","Reservation",outbox_events,processed_events TO fc_inventory');
      await db.query('GRANT SELECT, INSERT ON "ReservationLine" TO fc_inventory');
    } else {
      await db.query('REVOKE ALL ON ' + name + '._prisma_migrations FROM fc_' + name);
    }
    if (!inventory && legacy) {
      await db.query('BEGIN');
      try {
        for (const schema of legacySchemas.filter(schema => schema !== name)) {
          const { rows: tables } = await db.query('SELECT tablename FROM pg_tables WHERE schemaname = $1', [schema]);
          for (const { tablename } of tables) {
            if (schema === 'product' && tablename === 'cache_version') continue;
            const table = pg.escapeIdentifier(schema) + '.' + pg.escapeIdentifier(tablename);
            await db.query('LOCK TABLE ' + table + ' IN ACCESS EXCLUSIVE MODE');
            const { rowCount } = await db.query('SELECT 1 FROM ' + table + ' LIMIT 1');
            if (rowCount) throw new Error('Refusing to remove nonempty legacy table ' + table);
          }
          await db.query('DROP SCHEMA IF EXISTS ' + pg.escapeIdentifier(schema) + ' CASCADE');
        }
        // Retain the historical audit trail without making it an active ledger.
        await db.query('ALTER TABLE public._prisma_migrations RENAME TO flash_legacy_migrations');
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    await db.end();
  }
}
