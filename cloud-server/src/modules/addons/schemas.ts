import { z } from 'zod';

export const addonModeSchema = z.enum(['auto_enable', 'catalog']);

export const createServerAddonSchema = z.object({
  url: z.string().trim().min(8).max(2048),
  mode: addonModeSchema.optional().default('auto_enable'),
  enabled: z.boolean().optional().default(true),
  name: z.string().trim().min(1).max(120).optional(),
});

export const updateServerAddonSchema = z
  .object({
    mode: addonModeSchema.optional(),
    enabled: z.boolean().optional(),
    name: z.string().trim().min(1).max(120).optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: 'At least one field must be provided',
  });

export const setUserAddonPrefSchema = z.object({
  enabled: z.boolean(),
});

export const addonIdParamSchema = z.object({
  id: z.string().min(1).max(128),
});
