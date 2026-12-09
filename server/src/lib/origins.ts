/**
 * Builds the origin policy shared by CORS (REST) and the WebSocket upgrade check.
 * - Requests without an Origin header (curl, server-to-server, same-origin WS in some browsers) are allowed.
 * - In development every origin is allowed so the Vite dev server works out of the box.
 * - In production only origins listed in CORS_ORIGINS are allowed (`*` allows all); same-origin
 *   requests (frontend served by this server) don't need CORS and the WS check allows the host itself.
 */
export function createOriginPolicy(corsOrigins: string, isProduction: boolean) {
  const allowed = corsOrigins
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const allowAll = allowed.includes('*') || (!isProduction && allowed.length === 0);

  const isAllowed = (origin: string | undefined, host?: string): boolean => {
    if (!origin) return true;
    if (allowAll) return true;
    const normalized = origin.replace(/\/+$/, '');
    if (allowed.includes(normalized)) return true;
    if (host) {
      try {
        return new URL(normalized).host === host;
      } catch {
        return false;
      }
    }
    return false;
  };

  return { allowed, allowAll, isAllowed };
}
