/**
 * Client IP for rate limiting and guest checks (GPT P1-04). Forwarded
 * headers are honored only when the direct peer is a trusted proxy
 * (TRUSTED_PROXY_IPS, comma-separated; default loopback, which covers the
 * Cloudflare Tunnel / local reverse proxy topology). A directly connecting
 * client cannot spoof its identity through cf-connecting-ip or
 * x-forwarded-for.
 *
 * Extracted from sample.ts (R7 sub-gate A) so the IP policy module can use
 * it without an import cycle; sample.ts re-exports it for existing callers.
 */
export function clientIp(request: { ip?: string; headers: Record<string, string | string[] | undefined> }): string {
  const peer = directPeer(request);
  if (isTrustedProxyPeer(request)) {
    const cf = request.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf) return cf;
    const forwarded = request.headers['x-forwarded-for'];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
    if (first?.trim()) return first.trim();
  }
  return peer;
}

function directPeer(request: { ip?: string }): string {
  return (request.ip ?? 'unknown').replace(/^::ffff:/, '');
}

/**
 * True when the direct TCP peer is in TRUSTED_PROXY_IPS. The single source
 * of truth for "may this request's proxy-injected headers be believed":
 * forwarded client IPs (clientIp above) and, since Batch2-A X-S1, the
 * client-certificate fingerprint header (secure-access.ts).
 */
export function isTrustedProxyPeer(request: { ip?: string }): boolean {
  const trusted = new Set((process.env.TRUSTED_PROXY_IPS ?? '127.0.0.1,::1')
    .split(',').map((entry) => entry.trim().replace(/^::ffff:/, '')).filter(Boolean));
  return trusted.has(directPeer(request));
}
