import { createApp } from './app.js';
import { logger } from './utils/logger.js';
import { loadConfig } from './config/loadConfig.js';
import { createRedisClient } from './redis/client.js';
import { PolicyRepository } from './policies/repository.js';
import { PolicyCache } from './policies/cache.js';

const PORT = parseInt(process.env.PORT ?? '3000', 10);

const config = loadConfig();
const redis = createRedisClient(config.redis);
const repository = new PolicyRepository();
const cache = new PolicyCache(repository, Number(process.env.POLICY_REFRESH_MS ?? 10_000));
const adminKey = process.env.ADMIN_API_KEY;

if (!adminKey) {
  logger.fatal('ADMIN_API_KEY must be configured');
  process.exit(1);
}

try {
  await Promise.all([redis.connect(), repository.initialize()]);
  await cache.refresh();
} catch (err) {
  logger.fatal({ err }, 'Dependencies or policy snapshot unavailable during startup');
  redis.disconnect();
  await repository.close();
  process.exit(1);
}

const { app } = createApp({ config, redis, policyCache: cache,
  policyRepository: repository, adminKey });
cache.start();
const server = app.listen(PORT, () => {
  logger.info({ port: PORT }, 'Rate limiter service started');
});

async function shutdown(signal) {
  logger.info({ signal }, 'Shutdown signal received');

  server.close(async () => {
    try {
      await cache.close();
      const results = await Promise.allSettled([redis.quit(), repository.close()]);
      const failures = results.filter(result => result.status === 'rejected');
      if (failures.length) {
        failures.forEach(result => logger.error({ err: result.reason }, 'Error closing dependency'));
        process.exit(1);
      }
      logger.info('Redis and PostgreSQL connections closed');
    } catch (err) {
      logger.error({ err }, 'Error closing dependencies');
    }
    process.exit(0);
  });

  setTimeout(() => {
    logger.error('Forced shutdown after timeout');
    process.exit(1);
  }, 10_000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));
