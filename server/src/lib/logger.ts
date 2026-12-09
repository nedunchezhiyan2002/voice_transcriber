import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pino, type Logger, type TransportTargetOptions } from 'pino';

export type { Logger };

export interface LoggerOptions {
  /** Human-readable console output (development). */
  pretty?: boolean;
  /** Also append JSON logs to this file. */
  file?: string;
}

export function createLogger(level: string, opts: LoggerOptions | boolean = {}): Logger {
  const { pretty = false, file } = typeof opts === 'boolean' ? { pretty: opts } : opts;
  const base = {
    level,
    base: { service: 'vaani-server' },
    redact: { paths: ['req.headers.authorization', 'req.headers.cookie', '*.apiKey'], remove: true },
  };
  if (!pretty && !file) return pino(base);

  const targets: TransportTargetOptions[] = [
    pretty
      ? { target: 'pino-pretty', level, options: { colorize: true, translateTime: 'HH:MM:ss.l', ignore: 'pid,hostname,service' } }
      : { target: 'pino/file', level, options: { destination: 1 } },
  ];
  if (file) {
    const path = resolve(file);
    mkdirSync(dirname(path), { recursive: true });
    targets.push({ target: 'pino/file', level, options: { destination: path, append: true } });
  }
  return pino({ ...base, transport: { targets } });
}

/** Whether pino-pretty can be resolved (it's a devDependency, absent in production images). */
export async function canPrettyPrint(): Promise<boolean> {
  try {
    await import('pino-pretty');
    return true;
  } catch {
    return false;
  }
}
