import {
  createCipheriv, createECDH, createHmac, createPrivateKey, createSign, randomBytes,
  type KeyObject,
} from 'node:crypto';

// B2-G X-W6: Web Push protocol layer (RFC 8030 + RFC 8291 + RFC 8188
// aes128gcm + VAPID RFC 8292). Platform VAPID keys live ONLY in the
// environment (the platform-secret precedent: never in the database,
// never in tenant configuration):
//   SUZUBASE_WEB_PUSH_VAPID_PUBLIC_KEY   base64url, 65-byte point
//   SUZUBASE_WEB_PUSH_VAPID_PRIVATE_KEY  base64url, 32-byte scalar
//   SUZUBASE_WEB_PUSH_SUBJECT            'mailto:...' or an https URL
// When the keys are absent the feature reports unconfigured and the
// worker leaves deliveries pending (subscriptions may still be
// registered; nothing is sent and nothing is fabricated).

export interface WebPushSubscriptionKeys { endpoint: string; p256dh: string; auth: string; }

export interface WebPushTransportResult { status: number; retryAfterMs: number | null; }
export type WebPushTransport = (
  endpoint: string, init: { headers: Record<string, string>; body: Buffer },
) => Promise<WebPushTransportResult>;

export const defaultWebPushTransport: WebPushTransport = async (endpoint, init) => {
  const response = await fetch(endpoint, { method: 'POST', headers: init.headers, body: new Uint8Array(init.body) });
  await response.arrayBuffer().catch(() => undefined);
  const retryAfter = response.headers.get('retry-after');
  const seconds = retryAfter ? Number(retryAfter) : NaN;
  return { status: response.status, retryAfterMs: Number.isFinite(seconds) ? seconds * 1000 : null };
};

export interface WebPushDeps {
  transport: WebPushTransport;
  now: () => Date;
  random: () => number;
}

export const defaultWebPushDeps: WebPushDeps = {
  transport: defaultWebPushTransport,
  now: () => new Date(),
  random: () => Math.random(),
};

export interface VapidKeys { publicKey: string; privateKey: KeyObject; subject: string; }

export function vapidKeysFromEnv(env: NodeJS.ProcessEnv = process.env): VapidKeys | null {
  const publicKey = env.SUZUBASE_WEB_PUSH_VAPID_PUBLIC_KEY;
  const privateKey = env.SUZUBASE_WEB_PUSH_VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) return null;
  try {
    const publicBytes = Buffer.from(publicKey, 'base64url');
    if (publicBytes.length !== 65 || publicBytes[0] !== 0x04) return null;
    const jwk = {
      kty: 'EC', crv: 'P-256',
      x: publicBytes.subarray(1, 33).toString('base64url'),
      y: publicBytes.subarray(33, 65).toString('base64url'),
      d: privateKey,
    };
    return {
      publicKey,
      privateKey: createPrivateKey({ key: jwk, format: 'jwk' }),
      subject: env.SUZUBASE_WEB_PUSH_SUBJECT || 'mailto:suzubase@localhost',
    };
  } catch {
    return null;
  }
}

function hmacSha256(key: Buffer, data: Buffer) {
  return createHmac('sha256', key).update(data).digest();
}

// RFC 8291 section 3.3 + RFC 8188 section 2.3 key derivation, then a
// single-record aes128gcm encryption (payloads here are far below the
// 4096-byte record size).
export function encryptWebPushPayload(
  subscription: WebPushSubscriptionKeys, payload: Buffer, salt: Buffer = randomBytes(16),
): Buffer {
  const uaPublic = Buffer.from(subscription.p256dh, 'base64url');
  const authSecret = Buffer.from(subscription.auth, 'base64url');
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(uaPublic);
  const prkKey = hmacSha256(authSecret, sharedSecret);
  const ikm = hmacSha256(prkKey, Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic, Buffer.from([0x01]),
  ]));
  const prk = hmacSha256(salt, ikm);
  const cek = hmacSha256(prk, Buffer.concat([
    Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), Buffer.from([0x01]),
  ])).subarray(0, 16);
  const nonce = hmacSha256(prk, Buffer.concat([
    Buffer.from('Content-Encoding: nonce\0', 'utf8'), Buffer.from([0x01]),
  ])).subarray(0, 12);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const record = Buffer.concat([payload, Buffer.from([0x02])]);
  const ciphertext = Buffer.concat([cipher.update(record), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, ciphertext]);
}

export function vapidAuthorization(endpoint: string, keys: VapidKeys, now: Date): string {
  const audience = new URL(endpoint).origin;
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    aud: audience, exp: Math.floor(now.getTime() / 1000) + 12 * 3600, sub: keys.subject,
  })).toString('base64url');
  const signingInput = `${header}.${payload}`;
  const signer = createSign('SHA256');
  signer.update(signingInput);
  const signature = signer.sign({ key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `vapid t=${signingInput}.${signature}, k=${keys.publicKey}`;
}

export async function sendWebPush(
  subscription: WebPushSubscriptionKeys, payload: string, keys: VapidKeys, deps: WebPushDeps,
): Promise<WebPushTransportResult> {
  const url = new URL(subscription.endpoint);
  if (url.protocol !== 'https:') throw new Error('Web Push endpoint must be https');
  const body = encryptWebPushPayload(subscription, Buffer.from(payload, 'utf8'));
  return deps.transport(subscription.endpoint, {
    headers: {
      'Authorization': vapidAuthorization(subscription.endpoint, keys, deps.now()),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'TTL': '86400',
      'Urgency': 'normal',
    },
    body,
  });
}

export function webPushPublicKey(env: NodeJS.ProcessEnv = process.env): string | null {
  return vapidKeysFromEnv(env)?.publicKey ?? null;
}

// Operations helper (generating the platform env pair); the private
// scalar is left-padded to the full 32 bytes.
export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const publicKey = ecdh.getPublicKey().toString('base64url');
  const raw = ecdh.getPrivateKey();
  const privateKey = (raw.length === 32 ? raw : Buffer.concat([Buffer.alloc(32 - raw.length), raw])).toString('base64url');
  return { publicKey, privateKey };
}
