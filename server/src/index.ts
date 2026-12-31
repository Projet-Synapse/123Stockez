import { buildServer } from './app.js';
import { loadConfig } from './config.js';
import { PgDbClient } from './db/client.js';
import { runMigrations } from './db/migrate.js';

async function main() {
  const config = loadConfig();
  const db = new PgDbClient(config.DATABASE_URL);
  await runMigrations(db);

  const { app } = await buildServer({ config, db });

  const shutdown = async () => {
    app.log.info('Arrêt du serveur 123Stockez…');
    await app.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ host: config.HOST, port: config.PORT });
}

main().catch((err) => {
  console.error('Échec du démarrage 123Stockez:', err);
  process.exit(1);
});
