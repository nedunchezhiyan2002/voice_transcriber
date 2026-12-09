import type { ProviderInfo, ServerProviderId, STTProvider } from './types.js';

export class ProviderRegistry {
  private readonly providers = new Map<ServerProviderId, STTProvider>();

  constructor(
    providers: STTProvider[],
    private readonly preferred: ServerProviderId | 'browser',
  ) {
    for (const p of providers) this.providers.set(p.id, p);
  }

  get(id: ServerProviderId): STTProvider | undefined {
    return this.providers.get(id);
  }

  /** Provider descriptors for the UI, including the client-only Web Speech fallback. */
  list(): ProviderInfo[] {
    const server: ProviderInfo[] = [...this.providers.values()].map((p) => {
      const reason = p.unavailableReason();
      return { id: p.id, label: p.label, available: !reason, reason, runtime: 'server' };
    });
    return [...server, { id: 'browser', label: 'Browser (Web Speech API)', available: true, runtime: 'browser' }];
  }

  /** The configured default if usable, otherwise the first available server provider, else the browser fallback. */
  defaultProvider(): ProviderInfo['id'] {
    const list = this.list();
    const preferred = list.find((p) => p.id === this.preferred && p.available);
    if (preferred) return preferred.id;
    return list.find((p) => p.available && p.runtime === 'server')?.id ?? 'browser';
  }
}
