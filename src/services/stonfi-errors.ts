/**
 * STON.fi error classification (dependency-free so it is unit-testable).
 *
 * A single "pool not found" (code 1010) from one router is NOT proof that a
 * token has no liquidity: the simulator evaluates routers individually, and a
 * failure can also come from asset representation, router version handling
 * or provider trouble. Only `confirmedNoPool` (set after an independent pool
 * lookup) may be presented to users as "no route".
 */
export type StonfiErrorKind =
  | 'pool_not_found'        // simulator could not find a pool (unconfirmed)
  | 'invalid_asset'         // malformed / unparseable address
  | 'invalid_native'        // native TON representation rejected
  | 'unsupported_router'    // router version / type the SDK can't handle
  | 'insufficient_liquidity'
  | 'auth'                  // 401 / 403
  | 'rate_limited'          // 429
  | 'temporary'             // timeouts, 5xx, network
  | 'api_incompatible';     // anything else (HTTP 400 w/o known cause, schema)

export interface ClassifyInput {
  status?: number;
  message?: string;
  offerIsNative?: boolean;
  askIsNative?: boolean;
}

export function classifyStonfiError(i: ClassifyInput): StonfiErrorKind {
  const status = i.status;
  const m = String(i.message || '');

  if (status === 401 || status === 403) return 'auth';
  if (status === 429 || /rate.?limit|too many requests/i.test(m)) return 'rate_limited';
  if (
    (typeof status === 'number' && status >= 500) ||
    /timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network error/i.test(m)
  ) {
    return 'temporary';
  }
  if (/instance v\d+(\.\d+)? Router|router.*(version|unsupported|not supported)|unsupported router/i.test(m)) {
    return 'unsupported_router';
  }
  if (/insufficient liquidity|not enough liquidity|reserves? (too low|insufficient)|price impact/i.test(m)) {
    return 'insufficient_liquidity';
  }
  if (/invalid address|bad address|wrong address|cannot parse address|invalid (jetton|asset)|address.*(invalid|malformed|checksum)/i.test(m)) {
    return (i.offerIsNative || i.askIsNative) && /ton|native|pton/i.test(m)
      ? 'invalid_native'
      : 'invalid_asset';
  }
  if (/1010|could not find pool|pool (address )?not found|no pool/i.test(m)) return 'pool_not_found';
  return 'api_incompatible';
}

export class StonfiQuoteError extends Error {
  constructor(
    message: string,
    public readonly kind: StonfiErrorKind,
    public readonly status?: number,
    /** true only when an independent pool lookup proved no pool exists */
    public readonly confirmedNoPool: boolean = false
  ) {
    super(message);
    this.name = 'StonfiQuoteError';
  }
}

/** User-safe wording; never claims "no liquidity" unless it was confirmed. */
export function userMessageFor(kind: StonfiErrorKind, symbol: string, confirmedNoPool: boolean): string {
  if (kind === 'pool_not_found' && confirmedNoPool) {
    return `No swap route is available for ${symbol} right now.`;
  }
  switch (kind) {
    case 'auth':
    case 'rate_limited':
    case 'temporary':
      return 'The swap provider is temporarily unavailable. Please try again shortly.';
    case 'insufficient_liquidity':
      return `Liquidity for ${symbol} is too low for this amount. Try a smaller amount.`;
    default:
      return `We couldn't prepare a quote for ${symbol} right now. This is a routing/compatibility issue, not necessarily a lack of liquidity. Please try again later.`;
  }
}
