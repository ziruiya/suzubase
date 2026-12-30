import {
  ArgumentsHost, Catch, ExceptionFilter, HttpException, Injectable,
} from '@nestjs/common';

// B2-C item 2 (X-M1-L, decision Q2): API errors carry a stable machine
// code that never changes with language, while the human message may be
// localized when the client explicitly asks via Accept-Language
// (supported: ja / zh). Without an explicit supported language the
// original message is returned untouched. The filter also guarantees
// the `code` field on error bodies that Nest or domain code produced
// without one (domain bodies that already carry a code keep theirs).
// SCIM and OAuth error documents keep their own standards shapes.

export const SUPPORTED_LANGUAGES = ['ja', 'zh'] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export function parseAcceptLanguage(header: string | string[] | undefined): SupportedLanguage | undefined {
  const raw = Array.isArray(header) ? header.join(',') : header;
  if (!raw) return undefined;
  const candidates = raw.split(',').map((part) => {
    const [tag, ...params] = part.trim().split(';');
    const q = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
    return { tag: (tag ?? '').trim().toLowerCase(), quality: q ? Number(q.slice(2)) || 0 : 1 };
  }).filter((entry) => entry.tag && entry.quality > 0).sort((a, b) => b.quality - a.quality);
  for (const { tag } of candidates) {
    const base = tag.split('-')[0] as SupportedLanguage;
    if ((SUPPORTED_LANGUAGES as readonly string[]).includes(base)) return base;
  }
  return undefined;
}

// Message catalog keyed by the exact source message. Only messages in
// this catalog are ever localized; everything else passes through
// verbatim so no error text can be accidentally rewritten.
const MESSAGE_CATALOG: Record<string, Record<SupportedLanguage, string>> = {
  '无权限': { ja: '権限がありません', zh: '无权限' },
  'Unauthorized': { ja: '認証が必要です', zh: '需要登录' },
  'Invalid credentials': { ja: '認証情報が正しくありません', zh: '凭据不正确' },
  'Forbidden resource': { ja: '権限がありません', zh: '无权限' },
  'Not Found': { ja: '見つかりません', zh: '未找到' },
  'Bad Request': { ja: 'リクエストが不正です', zh: '请求不正确' },
  'Internal server error': { ja: 'サーバー内部エラー', zh: '服务器内部错误' },
  'Too Many Requests': { ja: 'リクエストが多すぎます', zh: '请求过多' },
  'Tenant not found': { ja: 'テナントが見つかりません', zh: '未找到租户' },
  'Branding asset not found': { ja: 'ブランディング画像が見つかりません', zh: '未找到品牌图片' },
  'Invitation not found': { ja: '招待が見つかりません', zh: '未找到邀请' },
};

export function localizeMessage(message: string, language: SupportedLanguage | undefined): string {
  if (!language) return message;
  return MESSAGE_CATALOG[message]?.[language] ?? message;
}

export function codeForStatus(status: number): string {
  switch (status) {
    case 400: return 'bad_request';
    case 401: return 'unauthorized';
    case 403: return 'forbidden';
    case 404: return 'not_found';
    case 409: return 'conflict';
    case 413: return 'payload_too_large';
    case 429: return 'too_many_requests';
    default: return status >= 500 ? 'internal_error' : `http_${status}`;
  }
}

interface ReplyLike {
  status(code: number): { send(body: unknown): unknown };
}

@Catch()
@Injectable()
export class ApiErrorShapeFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const reply = http.getResponse<ReplyLike>();
    const request = http.getRequest<{ url?: string; headers: Record<string, string | string[] | undefined> }>();
    const url = request.url ?? '';
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const response = exception.getResponse();
      const body: Record<string, unknown> = typeof response === 'string'
        ? { message: response }
        : { ...(response as Record<string, unknown>) };
      // SCIM (RFC 7645) and OAuth (RFC 6749) error documents have their
      // own mandated shapes; never rewrite them.
      if (Array.isArray(body.schemas)
        || (typeof body.error === 'string' && 'error_description' in body)) {
        return reply.status(status).send(body);
      }
      if (typeof body.statusCode !== 'number') body.statusCode = status;
      if (typeof body.code !== 'string' || !body.code) body.code = codeForStatus(status);
      const language = parseAcceptLanguage(request.headers['accept-language']);
      if (typeof body.message === 'string') body.message = localizeMessage(body.message, language);
      return reply.status(status).send(body);
    }
    // Errors that carry their own HTTP status (e.g. the raw-body
    // parser's 413) keep it: the stable code is derived from the status
    // exactly like for HttpExceptions.
    const carried = exception as { statusCode?: unknown; status?: unknown } | null;
    const carriedStatus = typeof carried?.statusCode === 'number' ? carried.statusCode
      : typeof carried?.status === 'number' ? carried.status : undefined;
    if (carriedStatus !== undefined && carriedStatus >= 400 && carriedStatus < 500) {
      const language = parseAcceptLanguage(request.headers['accept-language']);
      // C6 (U-11): the raw-body parser's 413 carries the numbers --
      // surface limit and received size in the message and as fields.
      const detail = exception as { limitBytes?: unknown; receivedBytes?: unknown } | null;
      const limitBytes = typeof detail?.limitBytes === 'number' ? detail.limitBytes : undefined;
      const receivedBytes = typeof detail?.receivedBytes === 'number' ? detail.receivedBytes : undefined;
      return reply.status(carriedStatus).send({
        statusCode: carriedStatus,
        code: codeForStatus(carriedStatus),
        ...(limitBytes !== undefined ? { limitBytes } : {}),
        ...(receivedBytes !== undefined ? { receivedBytes } : {}),
        message: localizeMessage(
          carriedStatus === 413
            ? (limitBytes !== undefined
              ? `Payload too large: the limit is ${limitBytes} bytes and the upload exceeded it (received at least ${receivedBytes ?? limitBytes + 1} bytes)`
              : 'Payload too large')
            : (exception as Error)?.message ?? 'Error', language),
      });
    }
    // Unknown failures: log the real error server-side and answer with
    // the stable 500 shape (never leak internals to the client).
    console.error('Unhandled API error on', url, exception);
    const language = parseAcceptLanguage(request.headers['accept-language']);
    return reply.status(500).send({
      statusCode: 500,
      code: 'internal_error',
      message: localizeMessage('Internal server error', language),
    });
  }
}
