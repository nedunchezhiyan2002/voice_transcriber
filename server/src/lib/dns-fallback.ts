import dns, { type LookupAddress, type LookupOptions } from 'node:dns';
import net from 'node:net';

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** Errors that mean "the system resolver could not answer", as opposed to a connection failure. */
const RESOLVER_FAILURES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ESERVFAIL', 'EREFUSED', 'ETIMEOUT']);

/**
 * A `dns.lookup` replacement: try the OS resolver first and, only if it cannot resolve the name,
 * ask the given public DNS servers. Some networks (e.g. phone hotspots) refuse to resolve cloud
 * database hostnames such as Neon's even though the hosts are reachable.
 */
export function createFallbackLookup(servers: string[]) {
  const resolver = new dns.promises.Resolver({ timeout: 4000, tries: 2 });
  resolver.setServers(servers);

  return function lookup(hostname: string, options: LookupOptions, callback: LookupCallback): void {
    dns.lookup(hostname, options, (err, address, family) => {
      if (!err || !RESOLVER_FAILURES.has(err.code ?? '') || net.isIP(hostname)) {
        callback(err, address, family);
        return;
      }
      resolver
        .resolve4(hostname)
        .then((ips) => {
          if (ips.length === 0) throw err;
          if (options.all) callback(null, ips.map((ip) => ({ address: ip, family: 4 })));
          else callback(null, ips[0]!, 4);
        })
        .catch(() => callback(err, '', 0));
    });
  };
}

/** A `pg` stream factory whose TCP socket resolves hostnames with {@link createFallbackLookup}. */
export function createFallbackStream(servers: string[]) {
  const lookup = createFallbackLookup(servers);
  return () => {
    const socket = new net.Socket();
    const connect = socket.connect.bind(socket) as (...args: unknown[]) => net.Socket;
    // pg calls socket.connect(port, host); route it through our lookup. The TLS layer still uses the
    // original hostname for SNI and certificate verification.
    (socket as unknown as { connect: (...args: unknown[]) => net.Socket }).connect = (port: unknown, host: unknown) =>
      typeof port === 'number' && typeof host === 'string' ? connect({ port, host, lookup }) : connect(port, host);
    return socket;
  };
}
