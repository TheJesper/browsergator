export type GatewayErrorCode =
  | 'QUEUE_FULL'
  | 'OUTCOME_UNKNOWN'
  | 'OPERATION_RECORDED'
  | 'TAB_NOT_FOUND'
  | 'TAB_PROTECTED'
  | 'LEASE_CONFLICT'
  | 'LEASE_EXPIRED'
  | 'BROWSER_DISCONNECTED'
  | 'NEEDS_HUMAN'
  | 'RESPONSE_BODY_UNAVAILABLE'
  | 'AUTH_REQUIRED'
  | 'INVALID_CONFIG'
  | 'INVALID_SELECTOR'
  | 'INVALID_SCREENSHOT_CLIP'
  | 'ELEMENT_NOT_FOUND'
  | 'ELEMENT_NOT_INTERACTABLE'
  | 'WAIT_TIMEOUT'
  | 'DIALOG_NOT_OPEN'
  | 'IDEMPOTENCY_CONFLICT'
  | 'EVALUATE_FAILED'
  | 'FRAME_NOT_FOUND'
  | 'WRITE_CONFIRM_REQUIRED'
  | 'INVALID_FETCH_URL'
  | 'FETCH_BODY_TOO_LARGE'
  | 'CONTEXT_NOT_FOUND'
  | 'CONTEXT_OWNER_MISMATCH'
  | 'CONTEXT_HAS_ACTIVE_LEASES'
  | 'RESTART_CONFIRM_REQUIRED'
  | 'RESTART_NOT_AVAILABLE'
  | 'INTERNAL_ERROR';

export class GatewayError extends Error {
  constructor(
    public readonly code: GatewayErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'GatewayError';
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {})
    };
  }
}

export function asGatewayError(error: unknown): GatewayError {
  if (error instanceof GatewayError) return error;
  return new GatewayError(
    'INTERNAL_ERROR',
    error instanceof Error ? error.message : 'Unexpected gateway error'
  );
}
