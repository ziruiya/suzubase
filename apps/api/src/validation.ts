import { BadRequestException } from '@nestjs/common';
import { z, ZodType } from 'zod';

export const identifier = z.uuid();

export function parseInput<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    // B2: every issue also carries the stable Zod issue CODE so API
    // consumers can localize by code instead of parsing the English
    // machine message (the message stays for server logs/debugging;
    // the web UI never renders array-body messages verbatim).
    throw new BadRequestException(result.error.issues.map(({ path, message, code }) => ({
      field: path.join('.'), code, message,
    })));
  }
  return result.data;
}

export function postgresErrorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') return error.code;
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string') return cause.code;
  return undefined;
}
