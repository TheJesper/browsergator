import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

/** One writer per path. Serial rotation preserves record order on both Windows and POSIX. */
export class RotatingFile {
  private tail: Promise<void> = Promise.resolve();
  private bytes = 0;
  private pending = 0;
  private pendingBytes = 0;

  constructor(private readonly path: string, private readonly maxBytes = 8 * 1024 * 1024) {}

  async initialize(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    this.bytes = await stat(this.path).then(s => s.size, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return 0;
      throw error;
    });
  }

  append(data: string | Buffer): Promise<void> {
    const size = Buffer.byteLength(data);
    if (size > this.maxBytes || this.pendingBytes + size > 8 * 1024 * 1024 || this.pending >= 1024) return Promise.reject(new Error('Log writer capacity reached'));
    this.pending++;
    this.pendingBytes += size;
    const next = this.tail.then(async () => {
      if (this.bytes && this.bytes + size > this.maxBytes) {
        await rm(this.path + '.1', { force: true });
        await rename(this.path, this.path + '.1');
        this.bytes = 0;
      }
      await appendFile(this.path, data, { mode: 0o600 });
      this.bytes += size;
    }).finally(() => { this.pending--; this.pendingBytes -= size; });
    this.tail = next.catch(() => undefined);
    return next;
  }
}
