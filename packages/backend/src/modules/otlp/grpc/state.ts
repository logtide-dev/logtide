/**
 * Whether this process receives OTLP over gRPC, for the admin pages and the
 * setup instructions. Apart from the server, so reading it loads nothing.
 */
export interface OtlpGrpcState {
  status: 'listening' | 'failed' | 'disabled' | 'stopped';
  port: number | null;
  tls: boolean;
  /** Why it is not listening. */
  error: string | null;
}

let state: OtlpGrpcState = { status: 'stopped', port: null, tls: false, error: null };

export function setOtlpGrpcState(next: Partial<OtlpGrpcState> & Pick<OtlpGrpcState, 'status'>): void {
  state = { port: null, tls: false, error: null, ...next };
}

export function getOtlpGrpcState(): OtlpGrpcState {
  return state;
}

/** For the setup instructions, only while it is listening. */
export function publicOtlpGrpc(publicUrl?: string): { otlpGrpc?: { port: number; tls: boolean; publicUrl?: string } } {
  if (state.status !== 'listening') return {};
  return { otlpGrpc: { port: state.port!, tls: state.tls, ...(publicUrl ? { publicUrl } : {}) } };
}
