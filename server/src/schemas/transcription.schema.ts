import { z } from 'zod';
import { LANGUAGES } from '../lib/text.js';

export const PROVIDERS = ['gemini', 'whisper', 'browser', 'manual'] as const;

const title = z.string().trim().min(1, 'Title cannot be empty').max(200, 'Title must be at most 200 characters');
const content = z.string().max(200_000, 'Transcript is too long (max 200k characters)');

export const CreateTranscriptionSchema = z.strictObject({
  title: title.optional(),
  content: content.refine((v) => v.trim().length > 0, 'Transcript content cannot be empty'),
  language_detected: z.enum(LANGUAGES).optional(),
  provider: z.enum(PROVIDERS).default('manual'),
  duration_seconds: z.number().min(0).max(24 * 60 * 60).default(0),
});

export const UpdateTranscriptionSchema = z
  .strictObject({
    title: title.optional(),
    content: content.refine((v) => v.trim().length > 0, 'Transcript content cannot be empty').optional(),
    language_detected: z.enum(LANGUAGES).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Provide at least one field to update');

export const ListQuerySchema = z.object({
  q: z.string().trim().max(200).optional().transform((v) => (v ? v : undefined)),
  language: z.enum(LANGUAGES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export const IdParamSchema = z.object({ id: z.uuid('Invalid transcription id') });

export type CreateTranscriptionInput = z.infer<typeof CreateTranscriptionSchema>;
export type UpdateTranscriptionInput = z.infer<typeof UpdateTranscriptionSchema>;
export type ListQuery = z.infer<typeof ListQuerySchema>;
