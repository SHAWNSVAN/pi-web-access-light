export interface DomainPolicy {
  allow: string[];
  deny: string[];
}

export interface SsrfConfig {
  allowRanges: string[];
  trustEnvProxy: boolean;
}

export interface ValidationOptions {
  allowRanges?: string[];
  trustEnvProxy?: boolean;
  domainPolicy?: DomainPolicy;
  proxy?: string;
  allowLoopback?: boolean;
}

export function loadSsrfConfig(): SsrfConfig;
export function loadFetchContentDomainPolicy(): DomainPolicy;
export function validateRemoteUrl(rawUrl: string | URL, options?: ValidationOptions): Promise<URL>;
