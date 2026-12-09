import { z } from 'zod';

export const connectTrackSchema = z.object({
  id: z.string().min(1).max(128),
  title: z.string().max(300),
  artist: z.string().max(300).optional(),
  thumb: z.string().max(1024).optional(),
  length: z.number().min(0).optional(),
  album: z.string().max(300).optional(),
});

export const playbackStateSchema = z.object({
  type: z.literal('playback.state'),
  track: connectTrackSchema.nullable().optional(),
  private: z.boolean().optional(),
  playing: z.boolean().optional(),
  wants: z.boolean().optional(),
  pos: z.number().min(0).optional(),
  queue: z.array(connectTrackSchema).max(200).optional(),
  queueIndex: z.number().int().min(0).optional(),
  volume: z.number().min(0).max(100).optional(),
  muted: z.boolean().optional(),
  shuffle: z.boolean().optional(),
  repeat: z.enum(['off', 'all', 'one']).optional(),
  since: z.number().int().min(0).optional(),
  quality: z.string().max(64).optional(),
});

export const playbackCommandSchema = z.object({
  type: z.literal('playback.command'),
  to: z.string().min(1).max(128),
  id: z.string().min(1).max(128),
  action: z.enum([
    'play',
    'pause',
    'toggle',
    'next',
    'previous',
    'seek',
    'volume',
    'mute',
    'shuffle',
    'repeat',
    'playTrack',
    'addToQueue',
    'jump',
    'remove',
    'move',
    'clearQueue',
  ]),
  pos: z.number().min(0).optional(),
  value: z.union([z.number(), z.boolean(), z.string()]).optional(),
  index: z.number().int().min(0).optional(),
  fromIndex: z.number().int().min(0).optional(),
  toIndex: z.number().int().min(0).optional(),
  track: connectTrackSchema.optional(),
  tracks: z.array(connectTrackSchema).max(200).optional(),
  mode: z.enum(['off', 'all', 'one']).optional(),
});

export const playbackAckSchema = z.object({
  type: z.literal('playback.ack'),
  to: z.string().min(1).max(128),
  id: z.string().min(1).max(128),
  ok: z.boolean(),
  reason: z.string().max(128).optional(),
});

export const playbackTransferSchema = z.object({
  type: z.literal('playback.transfer'),
  to: z.string().min(1).max(128),
  id: z.string().min(1).max(128),
  queue: z.array(connectTrackSchema).max(200).optional(),
  index: z.number().int().min(0).optional(),
  pos: z.number().min(0).optional(),
  playing: z.boolean().optional(),
});

export const remoteInputSchema = z.object({
  type: z.literal('remote.input'),
  to: z.string().min(1).max(128),
  key: z
    .enum([
      'UP',
      'DOWN',
      'LEFT',
      'RIGHT',
      'OK',
      'BACK',
      'HOME',
      'PLAY_PAUSE',
      'NEXT',
      'PREVIOUS',
      'FORWARD',
      'REWIND',
      'VOLUME_UP',
      'VOLUME_DOWN',
      'MUTE',
    ])
    .optional(),
  repeat: z.boolean().optional(),
  text: z.string().max(500).optional(),
});

export const presenceUpdateSchema = z.object({
  type: z.literal('presence.update'),
  deviceName: z.string().trim().min(1).max(80).optional(),
  active: z.boolean().optional(),
  capabilities: z
    .array(z.enum(['playback', 'queue', 'volume', 'tv_dpad']))
    .max(10)
    .optional(),
});

export const pingMessageSchema = z.object({
  type: z.literal('ping'),
  c: z.number().optional(),
});

export const wsAuthMessageSchema = z.object({
  type: z.literal('auth'),
  token: z.string().min(16).max(4096),
  capabilities: z
    .array(z.enum(['playback', 'queue', 'volume', 'tv_dpad']))
    .max(10)
    .optional(),
});

export const connectClientMessageSchema = z.discriminatedUnion('type', [
  wsAuthMessageSchema,
  presenceUpdateSchema,
  playbackStateSchema,
  playbackCommandSchema,
  playbackAckSchema,
  playbackTransferSchema,
  remoteInputSchema,
  pingMessageSchema,
]);

export type PlaybackStateMessage = z.infer<typeof playbackStateSchema>;
export type ConnectClientMessage = z.infer<typeof connectClientMessageSchema>;

export const createGuestPinBodySchema = z.object({
  deviceId: z.string().trim().min(4).max(128).optional(),
  deviceName: z.string().trim().min(1).max(80).optional(),
  pinTtlSeconds: z.number().int().min(60).max(3600).optional(),
  sessionTtlSeconds: z.number().int().min(300).max(86400).optional(),
});

export const guestJoinBodySchema = z.object({
  pin: z
    .string()
    .trim()
    .transform((v) => v.replace(/[\s-]/g, ''))
    .refine((v) => /^\d{6}$/.test(v), 'PIN must be 6 digits'),
  guestName: z.string().trim().min(1).max(64).default('Guest'),
});

export const registerTvBodySchema = z.object({
  deviceId: z.string().trim().min(4).max(128).optional(),
  deviceName: z.string().trim().min(1).max(80).optional(),
  lanIp: z
    .string()
    .trim()
    .refine(
      (ip) => /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) || /^[0-9a-fA-F:]+$/.test(ip),
      'lanIp must be a valid IPv4 or IPv6 address'
    ),
  appLink: z.string().trim().min(3).max(256).optional(),
});

export const tvPairStartBodySchema = z.object({
  lanIp: z
    .string()
    .trim()
    .refine(
      (ip) => /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) || /^[0-9a-fA-F:]+$/.test(ip),
      'lanIp must be a valid IPv4 or IPv6 address'
    )
    .optional(),
});

export const tvPairConfirmBodySchema = z.object({
  code: z
    .string()
    .trim()
    .transform((v) => v.replace(/[\s-]/g, '').toUpperCase())
    .refine((v) => /^[0-9A-F]{6}$/.test(v), 'Pairing code must be 6 hex characters (0-9, A-F)'),
});

export const tvSaveCredentialsBodySchema = z.object({
  certPem: z.string().min(64).max(16384),
  keyPem: z.string().min(64).max(16384),
});

