/** Local protocol submissions in order. A submission does not prove delivery. */
export type SubmissionProtocol = 'http1' | 'http2' | 'http3';
export type FallbackReason =
  | 'h3-capacity'
  | 'h3-connect-limit'
  | 'h3-connect-failed'
  | 'h3-backoff'
  | 'h3-not-sent'
  | 'h3-rejected'
  | 'h3-idempotent';

/** Native measurements through response handoff or request failure, across redirects. */
export interface RequestDiagnostics {
  readonly connectionAttempts: number;
  readonly tcpAttempts: number;
  readonly quicAttempts: number;
  readonly httpAttempts: number;
  readonly extraHttpAttempts: number;
  readonly redirects: number;
  readonly protocols: readonly SubmissionProtocol[];
  readonly fallbackReasons: readonly FallbackReason[];
  readonly timings: {
    readonly queueMs: number;
    readonly tcpConnectMs?: number;
    readonly quicConnectMs?: number;
    readonly firstSendMs?: number;
    readonly headersMs?: number;
    readonly elapsedMs: number;
  };
}

/** Only the versioned native bridge emits these records. */
export function freezeDiagnostics(record: RequestDiagnostics): RequestDiagnostics {
  Object.freeze(record.protocols);
  Object.freeze(record.fallbackReasons);
  Object.freeze(record.timings);
  return Object.freeze(record);
}

export function readDiagnostics(text: string): RequestDiagnostics {
  return freezeDiagnostics(JSON.parse(text) as RequestDiagnostics);
}
