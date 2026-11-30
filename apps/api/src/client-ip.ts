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
  const peer = (request.ip ?? 'unknown').replace(/^::ffff:/, '');
  const trusted = new Set((process.env.TRUSTED_PROXY_IPS ?? '127.0.0.1,::1')
    .split(',').map((entry) => entry.trim().replace(/^::ffff:/, '')).filter(Boolean));
  if (trusted.has(peer)) {
    const cf = request.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf) return cf;
    const forwarded = request.headers['x-forwarded-for'];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
    if (first?.trim()) return first.trim();
  }
  return peer;
}
