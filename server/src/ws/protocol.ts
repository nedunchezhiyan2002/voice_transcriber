import { z } from 'zod';
import { LANGUAGE_HINTS } from '../services/stt/types.js';

/**
 * WebSocket protocol for `/ws/transcribe`.
 *
 * Client → server: JSON control messages (below) and binary frames carrying
 * 16-bit little-endian mono PCM at the negotiated sample rate.
 */
export const ClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('start'),
    language: z.enum(LANGUAGE_HINTS).default('auto'),
    provider: z.enum(['gemini', 'whisper']).optional(),
    sampleRate: z.number().int().min(8000).max(48000).default(16000),
  }),
  z.object({ type: z.literal('pause') }),
  z.object({ type: z.literal('resume') }),
  z.object({ type: z.literal('stop') }),
  z.object({ type: z.literal('ping') }),
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

export type ServerMessage =
  | { type: 'ready'; sessionId: string; provider: string; language: string }
  | { type: 'status'; status: 'connecting' | 'ready' | 'reconnecting' | 'paused' | 'listening' }
  | { type: 'partial'; segmentId: number; text: string }
  | { type: 'final'; segmentId: number; text: string; language: string }
  | { type: 'error'; code: string; message: string; fatal: boolean }
  | {
      type: 'stopped';
      durationSeconds: number;
      language: string;
      /** Diagnostics about the audio received and what the provider returned. */
      stats?: { audioSeconds: number; peakLevel: number; avgLevel: number; partials: number; segments: number };
    }
  | { type: 'pong'; t: number };
