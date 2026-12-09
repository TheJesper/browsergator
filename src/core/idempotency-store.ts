import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { GatewayError } from '../errors.js';

type State = 'queued' | 'accepted' | 'verified' | 'failed' | 'outcome_unknown';
interface Receipt { state: State; fingerprint: string; updated: number; finished: number; page: string | null }
interface Entry { fingerprint: string; expiresAt: number; promise: Promise<unknown> }

/** Operation results stay in RAM. Durable rows contain receipts and page ownership metadata. */
export class IdempotencyStore {
  private readonly entries = new Map<string, Entry>();
  private readonly db: DatabaseSync;

  constructor(private readonly ttlMs = 5 * 60_000, private readonly maxEntries = 1000,
    private readonly now: () => number = Date.now, path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`CREATE TABLE IF NOT EXISTS receipts (
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, state TEXT NOT NULL,
      updated INTEGER NOT NULL, finished INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS temporary_pages (ticket TEXT PRIMARY KEY, instance TEXT NOT NULL, page TEXT);
      CREATE TABLE IF NOT EXISTS page_owners (page TEXT PRIMARY KEY, owner TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS receipt_age ON receipts(updated);
      UPDATE receipts SET state='outcome_unknown', finished=1 WHERE state='accepted' AND finished=0;
      UPDATE receipts SET state='failed', finished=1 WHERE state='queued';`);
    if (!this.db.prepare('PRAGMA table_info(receipts)').all().some(row => row['name'] === 'page')) {
      this.db.exec('ALTER TABLE receipts ADD COLUMN page TEXT');
    }
  }

  close(): void { this.db.close(); }

  temporaryPages(): Array<{ ticket: string; instance: string; page: string | null }> {
    return this.db.prepare('SELECT ticket, instance, page FROM temporary_pages').all().map(row => ({
      ticket: String(row['ticket']), instance: String(row['instance']), page: row['page'] === null ? null : String(row['page'])
    }));
  }

  reserveTemporaryPage(ticket: string, instance: string): void {
    const inserted = this.db.prepare('INSERT INTO temporary_pages(ticket, instance) SELECT ?, ? WHERE (SELECT COUNT(*) FROM temporary_pages) < 4').run(ticket, instance);
    if (!inserted.changes) throw new GatewayError('QUEUE_FULL', 'Temporary page limit reached; inspect temporaryPages in gateway status');
  }

  bindTemporaryPage(ticket: string, page: string): void {
    this.db.prepare('UPDATE temporary_pages SET page=? WHERE ticket=?').run(page, ticket);
  }

  finishTemporaryPage(ticket: string): void {
    this.db.prepare('DELETE FROM temporary_pages WHERE ticket=?').run(ticket);
  }

  pageOwners(): Map<string, string> {
    const rows = this.db.prepare('SELECT page, owner FROM page_owners').all();
    return new Map(rows.map(row => [String(row['page']), String(row['owner'])]));
  }

  setPageOwner(page: string, owner: string): void {
    this.db.prepare('INSERT OR REPLACE INTO page_owners VALUES (?,?)').run(page, owner);
  }

  forgetPage(page: string): void {
    this.db.prepare('DELETE FROM page_owners WHERE page=?').run(page);
  }

  private key(scope: string, key: string): string {
    return createHash('sha256').update(JSON.stringify([scope, key])).digest('hex');
  }

  recordCreatedPage(scope: string, key: string, pageId: string): void {
    this.db.prepare('UPDATE receipts SET page=? WHERE id=?').run(pageId, this.key(scope, key));
  }

  receipt(scope: string, key: string) {
    const row = this.find(this.key(scope, key));
    return row ? { state: row.state, ...(row.page ? { pageId: row.page } : {}), finished: Boolean(row.finished), updatedAt: new Date(row.updated).toISOString() } : null;
  }

  private find(id: string): Receipt | undefined {
    return this.db.prepare('SELECT fingerprint, state, updated, finished, page FROM receipts WHERE id=?').get(id) as unknown as Receipt | undefined;
  }

  async run<T>(scope: string, key: string, fingerprint: string,
    operation: (accepted: () => void) => Promise<T>, verify = false): Promise<T> {
    const id = this.key(scope, key);
    const now = this.now();
    for (const [k, item] of this.entries) if (item.expiresAt <= now) this.entries.delete(k);
    const existing = this.find(id);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new GatewayError('IDEMPOTENCY_CONFLICT', 'Key has a different request fingerprint');
      const cached = this.entries.get(id);
      if (cached) return cached.promise as Promise<T>;
      throw new GatewayError(existing.state === 'outcome_unknown' ? 'OUTCOME_UNKNOWN' : 'OPERATION_RECORDED',
        'Operation already recorded; inspect receipt before further action', { state: existing.state, finished: Boolean(existing.finished) });
    }
    // Never evict unresolved work to admit another request. Completed receipts last 24h.
    this.db.prepare('DELETE FROM receipts WHERE finished=1 AND updated < ?').run(now - 86_400_000);
    const count = this.db.prepare('SELECT count(*) AS n FROM receipts').get()!;
    if (Number(count['n']) >= 100000) throw new GatewayError('QUEUE_FULL', 'Receipt journal is full');
    this.db.prepare("INSERT INTO receipts (id,fingerprint,state,updated) VALUES (?,?,'queued',?)").run(id,fingerprint,now);
    const update = (state: State, finished: number) => {
      this.db.prepare('UPDATE receipts SET state=?, finished=?, updated=? WHERE id=?').run(state,finished,this.now(),id);
    };
    let dispatched = false;
    const accepted = () => { update('accepted', 0); dispatched = true; };
    const promise = Promise.resolve().then(async () => {
      try {
        const value = await operation(accepted);
        update(verify ? 'verified' : 'accepted', 1);
        // Large results are delivered once. The durable receipt still prevents replay.
        let cacheable = false;
        try { cacheable = Buffer.byteLength(JSON.stringify(value) ?? '') <= 65_536; } catch { /* non-JSON result */ }
        if (!cacheable) this.entries.delete(id);
        return value;
      } catch (error) {
        update(dispatched ? 'outcome_unknown' : 'failed', 1);
        if (dispatched) throw new GatewayError('OUTCOME_UNKNOWN', 'Dispatched operation could not be verified; do not replay', { idempotencyKey: key });
        throw error;
      }
    });
    this.entries.set(id, { fingerprint, promise, expiresAt: Infinity });
    try { return await promise; }
    finally {
      const current = this.entries.get(id);
      if (current) current.expiresAt = this.now() + this.ttlMs;
      if (this.entries.size > this.maxEntries) {
        for (const [k,e] of this.entries) {
          if (e.expiresAt !== Infinity) this.entries.delete(k);
          if (this.entries.size <= this.maxEntries) break;
        }
      }
    }
  }
}
