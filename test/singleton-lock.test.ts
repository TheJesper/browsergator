import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';

import { SingletonLock } from '../src/core/singleton-lock.js';

describe('SingletonLock', () => {
  it('rejects a second live owner and can be reacquired after release', async () => {
    const path = resolve(process.cwd(), '.tmp', 'test-data', `singleton-${process.pid}.lock`);
    const first = new SingletonLock(path);
    const second = new SingletonLock(path);
    await first.acquire();
    try {
      await expect(second.acquire()).rejects.toThrow(/already running/);
    } finally {
      await first.release();
    }
    await second.acquire();
    await second.release();
    const contenders = Array.from({ length: 10 }, () => new SingletonLock(path));
    const attempts = await Promise.allSettled(contenders.map(lock => lock.acquire()));
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    for (const [i, result] of attempts.entries()) if (result.status === 'rejected') await contenders[i]!.release();
    await expect(second.acquire()).rejects.toThrow(/already running/);
    await Promise.all(contenders.map(lock => lock.release()));
  });
});
