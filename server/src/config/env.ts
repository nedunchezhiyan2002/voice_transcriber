import { z } from 'zod';

const bool = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

const optionalUrl = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v ? v : undefined))
  .pipe(z.url().optional());

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(8080),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Also write JSON logs to this file. Defaults to logs/dev.log in development. */
  LOG_FILE: z.string().trim().optional().transform((v) => (v ? v : undefined)),

  DATABASE_URL: z.string().default('postgres://vaani:vaani@localhost:5432/vaani'),
  DATABASE_SSL: bool.default(false),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
  /**
   * Public DNS servers to try when the OS resolver cannot resolve the database host (some networks,
   * e.g. phone hotspots, refuse cloud DB hostnames). Comma separated; set to "off" to disable.
   */
  DATABASE_DNS_FALLBACK: z
    .string()
    .default('1.1.1.1,8.8.8.8')
    .transform((v) => (['', 'off', 'false', 'none'].includes(v.trim().toLowerCase()) ? [] : v.split(',').map((s) => s.trim()).filter(Boolean))),
  RUN_MIGRATIONS_ON_START: bool.default(true),

  /** Allow new accounts to be created. Set to false after creating your own account to close sign-ups. */
  ALLOW_SIGNUPS: bool.default(true),
  /** `lax` for same-site deployments; `none` when the frontend is on a different site (e.g. Vercel → Render). */
  SESSION_COOKIE_SAMESITE: z.enum(['lax', 'none']).default('lax'),

  /** Comma separated list of allowed browser origins. Empty = same-origin only (plus any origin in development). */
  CORS_ORIGINS: z.string().default(''),

  GEMINI_API_KEY: z.string().trim().optional().transform((v) => (v ? v : undefined)),
  GEMINI_MODEL: z.string().default('gemini-3.8-live'),
  GEMINI_API_VERSION: z.string().default('v1alpha'),
  /** Live models answer in AUDIO by default; we ignore the model's reply and only use input transcription. */
  GEMINI_RESPONSE_MODALITY: z.enum(['AUDIO', 'TEXT']).default('AUDIO'),

  STT_DEFAULT_PROVIDER: z.enum(['gemini', 'whisper', 'browser']).default('gemini'),
  /** Base URL of an OpenAI-compatible transcription server (faster-whisper-server / speaches / whisper.cpp server). */
  WHISPER_URL: optionalUrl,
  WHISPER_MODEL: z.string().default('Systran/faster-whisper-small'),

  /** Base URL of an OpenAI-compatible speech server (Kokoro-FastAPI, openedai-speech/Piper). */
  TTS_HTTP_URL: optionalUrl,
  TTS_MODEL: z.string().default('kokoro'),
  TTS_VOICE: z.string().default('af_heart'),

  /** Directory containing the built React app. When present it is served by Express (single-container deploy). */
  CLIENT_DIST_DIR: z.string().optional(),
  MAX_SESSION_SECONDS: z.coerce.number().int().positive().default(60 * 60),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}
