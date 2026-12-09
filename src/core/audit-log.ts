import { RotatingFile } from './rotating-file.js';
import { redact } from './redaction.js';

export interface AuditEvent {
  action: string;
  outcome: 'success' | 'error';
  agentId?: string;
  taskId?: string;
  leaseOwnerId?: string;
  clientSessionId?: string;
  correlationId?: string;
  pageId?: string;
  errorCode?: string;
  details?: Record<string, unknown>;
}

export interface AuditSink {
  write(event: AuditEvent): Promise<void>;
}

export class JsonlAuditLog implements AuditSink {
  private readonly file: RotatingFile;

  constructor(filePath: string, maxBytes?: number) {
    this.file = new RotatingFile(filePath, maxBytes);
  }
  initialize(): Promise<void> { return this.file.initialize(); }
  write(event: AuditEvent): Promise<void> {
    return this.file.append(JSON.stringify(redact({ timestamp: new Date().toISOString(), ...event })) + '\n');
  }
}

export class MemoryAuditLog implements AuditSink {
  readonly events: AuditEvent[] = [];

  async write(event: AuditEvent): Promise<void> {
    this.events.push(redact(event));
  }
}
