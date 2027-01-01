import { loadConfig } from '../src/config/loadConfig.js';
import { PolicyRepository } from '../src/policies/repository.js';

const repository = new PolicyRepository();
try {
  const rules = loadConfig().rateLimiter.rules ?? [];
  await repository.initialize();
  await repository.seed(rules);
  process.stdout.write(`Seeded missing policies from config.yml (${rules.length} candidates)\n`);
} finally {
  await repository.close();
}
