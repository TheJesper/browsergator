import { describe, expect, it, vi } from 'vitest';

import { WebSocketCdpDriver } from '../src/cdp/websocket-cdp-driver.js';

describe('CDP attachment readiness (no browser connection)', () => {
  it.each([false, true])('waits for outstanding domain enablement even after session assignment (reject=%s)', async (reject) => {
    const driver = new WebSocketCdpDriver('http://127.0.0.1:1') as unknown as {
      sessionByPage: Map<string, string>;
      attaching: Map<string, Promise<void>>;
      ensureAttached(target: { targetId: string }): Promise<void>;
    };
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((resolve, rejectPromise) => { finish = resolve; fail = rejectPromise; });
    driver.sessionByPage.set('owned', 'session');
    driver.attaching.set('owned', pending);
    const observed = driver.ensureAttached({ targetId: 'owned' });
    expect(observed).toBe(pending);
    if (reject) {
      const check = expect(observed).rejects.toThrow('Network.enable failed');
      fail(new Error('Network.enable failed'));
      await check;
    } else {
      finish();
      await observed;
    }
  });

  it('coalesces health checks and ignores a late failure from a superseded socket', async () => {
    vi.useFakeTimers();
    const driver = new WebSocketCdpDriver('http://127.0.0.1:1', 500, undefined, 100) as unknown as {
      socket: { readyState: number; terminate(): void };
      send: ReturnType<typeof vi.fn>;
      startHealthPing(): void;
      stopHealthPing(): void;
    };
    const previous = { readyState: 1, terminate: vi.fn() };
    const replacement = { readyState: 1, terminate: vi.fn() };
    let fail!: (e: Error) => void;
    try {
      driver.socket = previous;
      driver.send = vi.fn(() => new Promise((_resolve, reject) => { fail = reject; }));
      driver.startHealthPing();
      await vi.advanceTimersByTimeAsync(500);
      expect(driver.send).toHaveBeenCalledTimes(1);
      driver.socket = replacement;
      fail(Error('timed out'));
      await vi.advanceTimersByTimeAsync(100);
      expect(replacement.terminate).not.toHaveBeenCalled();
      driver.send = vi.fn().mockRejectedValue(Error('timed out'));
      driver.startHealthPing();
      await vi.advanceTimersByTimeAsync(100);
      expect(replacement.terminate).toHaveBeenCalledTimes(1);
    } finally { driver.stopHealthPing(); vi.useRealTimers(); }
  });

  it('opens the recovery circuit and cancels outstanding probes on shutdown', async () => {
    vi.useFakeTimers();
    const driver = new WebSocketCdpDriver('http://127.0.0.1:1');
    const connect = vi.spyOn(driver as unknown as { connect(): Promise<void> }, 'connect')
      .mockRejectedValue(Error('CDP unavailable'));
    try {
      await driver.start();
      await vi.advanceTimersByTimeAsync(8000);
      expect(driver.status().circuitOpen).toBe(true);
      const attempts = connect.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30000);
      expect(connect).toHaveBeenCalledTimes(attempts);
      await vi.advanceTimersByTimeAsync(31000);
      expect(connect).toHaveBeenCalledTimes(attempts + 1);
      await driver.stop();
      await vi.advanceTimersByTimeAsync(120000);
      expect(connect).toHaveBeenCalledTimes(attempts + 1);
    } finally { await driver.stop(); vi.useRealTimers(); }
  });
});
