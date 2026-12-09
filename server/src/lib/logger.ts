import { pino, type Logger } from 'pino';

export type { Logger };

export function createLogger(level: string, pretty = false): Logger {
  return pino({
    level,
    base: { service: 'vaani-server' },
    redact: { paths: ['req.headers.authorization', 'req.headers.cookie', '*.apiKey'], remove: true },
    ...(pretty
      ? { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss.l', ignore: 'pid,hostname,service' } } }
      : {}),
  });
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
