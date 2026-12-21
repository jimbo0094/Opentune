import { z } from 'zod';

export const remoteLoginProviderSchema = z.enum(['youtube', 'spotify', 'addon']);

export const addonRemoteAuthSchema = z.object({
  loginUrl: z.string().url().max(1024),
  cookieDomains: z.array(z.string().min(1).max(255)).min(1).max(8),
  cookieName: z.string().min(1).max(128),
  label: z.string().max(120).optional(),
});

export const createRemoteLoginSessionSchema = z.object({
  provider: remoteLoginProviderSchema,
  width: z.number().int().min(320).max(1280).optional(),
  height: z.number().int().min(480).max(1280).optional(),
  addonAuth: addonRemoteAuthSchema.optional(),
});

export const remoteLoginWsAuthSchema = z.object({
  type: z.literal('auth'),
  token: z.string().min(10).max(4096),
});

export const ALLOWED_KEYS = [
  'Enter',
  'Backspace',
  'Tab',
  'Escape',
  'Delete',
  'Home',
  'End',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'SelectAll',
] as const;

export const remoteLoginClientCommandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('click'),
    x: z.number().finite().min(0).max(2000),
    y: z.number().finite().min(0).max(2000),
  }),
  z.object({
    type: z.literal('mousedown'),
    x: z.number().finite().min(0).max(2000),
    y: z.number().finite().min(0).max(2000),
  }),
  z.object({
    type: z.literal('mousemove'),
    x: z.number().finite().min(0).max(2000),
    y: z.number().finite().min(0).max(2000),
  }),
  z.object({
    type: z.literal('mouseup'),
    x: z.number().finite().min(0).max(2000),
    y: z.number().finite().min(0).max(2000),
  }),
  z.object({
    type: z.literal('wheel'),
    x: z.number().finite().min(0).max(2000),
    y: z.number().finite().min(0).max(2000),
    deltaX: z.number().finite().min(-2000).max(2000),
    deltaY: z.number().finite().min(-2000).max(2000),
  }),
  z.object({
    type: z.literal('type'),
    text: z.string().min(1).max(512),
  }),
  z.object({
    type: z.literal('key'),
    key: z.enum(ALLOWED_KEYS),
  }),
  z.object({
    type: z.literal('reload'),
  }),
  z.object({
    type: z.literal('back'),
  }),
  z.object({
    type: z.literal('cancel'),
  }),
]);
