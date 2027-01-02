import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    // Les suites d'intégration partagent la même base PostgreSQL (DATABASE_URL) et la réinitialisent :
    // elles doivent s'exécuter l'une après l'autre.
    fileParallelism: false,
  },
});
