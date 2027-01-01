import { describe, it, expect, jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { PolicyRepository } from '../../src/policies/repository.js';
import { logger } from '../../src/utils/logger.js';

describe('PostgreSQL idle client failure', () => {
  it('handles a pool error without crashing or logging connection details', () => {
    const pool = new EventEmitter();
    const spy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      new PolicyRepository(pool);
      expect(() => pool.emit('error', new Error('secret connection detail'))).not.toThrow();
      expect(spy).toHaveBeenCalled();
      expect(JSON.stringify(spy.mock.calls)).not.toContain('secret connection detail');
    } finally { spy.mockRestore(); }
  });
});
