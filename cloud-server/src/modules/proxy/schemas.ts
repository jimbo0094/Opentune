import { z } from 'zod';

export const proxyProfileSchema = z
  .enum(['none', 'ytm', 'yt_web', 'yt_botguard', 'yt_stream', 'spotify', 'apple', 'lyrics', 'addon'])
  .default('none');

export type ProxyProfile = z.infer<typeof proxyProfileSchema>;

const headersRecordSchema = z
  .record(z.string().max(128), z.string().max(16384))
  .refine((obj) => Object.keys(obj).length <= 40, 'Too many upstream headers')
  .optional();

export const proxyTicketBodySchema = z.object({
  url: z.string().url().max(4096),
  profile: proxyProfileSchema,
  headers: headersRecordSchema,
  ttlSeconds: z.number().int().min(30).max(86400).optional(),
});

export const proxyFetchBodySchema = z.object({
  url: z.string().url().max(4096),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).default('GET'),
  profile: proxyProfileSchema,
  headers: headersRecordSchema,
  body: z.string().max(4 * 1024 * 1024).optional(),
  responseType: z.enum(['text', 'base64']).default('text'),
});

export const proxyStreamQuerySchema = z.object({
  st: z.string().min(16).max(8192).optional(),
  u: z.string().min(4).max(6000).optional(),
  profile: proxyProfileSchema.optional(),
});

export const proxyYoutubeMetaQuerySchema = z.object({
  refresh: z.enum(['0', '1', 'true', 'false']).optional(),
});

export const proxyYoutubeDecipherBodySchema = z.object({
  items: z
    .array(
      z
        .object({
          url: z.string().max(8192).optional(),
          signatureCipher: z.string().max(8192).optional(),
        })
        .refine((item) => Boolean(item.url?.trim() || item.signatureCipher?.trim()), {
          message: 'Each decipher item requires url or signatureCipher',
        })
    )
    .min(1)
    .max(32),
  poToken: z.string().max(1024).optional(),
});

