import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { performance } from 'node:perf_hooks';

export interface ConsensusOperationContext {
  operation: string;
  operationId: string;
  streamAttempt: number;
  stateId?: string;
}

export const consensusOperation = new AsyncLocalStorage<ConsensusOperationContext>();

export function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}

// Log only the Beacon API path, never provider URL prefixes, credentials or query parameters.
export function consensusEndpoint(url: string): string {
  const path = url.split(/[?#]/, 1)[0];
  const index = path.search(/\/eth\/v\d+\//);
  return index < 0 ? 'unknown' : path.slice(index);
}

export function providerHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

// A dRPC provider selector is routing metadata, not an API credential.
export function requestedProviderIds(url: string): string | undefined {
  try {
    const value = new URL(url).searchParams.get('provider_ids');
    return value && /^[a-zA-Z0-9_.-]{1,128}(,[a-zA-Z0-9_.-]{1,128})*$/.test(value) && value.length <= 256
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

// Explicit allowlist: provider correlation IDs and useful transport metadata only.
// Do not log request headers, cookies, account/owner IDs or arbitrary response headers.
const RESPONSE_HEADERS = [
  'x-drpc-trace-id',
  'x-drpc-request-id',
  'x-drpc-provider-id',
  'x-alchemy-trace-id',
  'x-alchemy-request-id',
  'x-request-id',
  'request-id',
  'x-trace-id',
  'x-correlation-id',
  'traceparent',
  'cf-ray',
  'x-amzn-trace-id',
  'content-length',
  'content-type',
  'content-encoding',
  'transfer-encoding',
  'retry-after',
  'x-envoy-upstream-service-time',
  'eth-consensus-version',
  'eth-execution-optimistic',
  'eth-finalized',
] as const;

export function consensusResponseHeaders(get: (name: string) => string | string[] | null | undefined) {
  const headers: Record<string, string> = {};
  for (const name of RESPONSE_HEADERS) {
    const value = get(name);
    if (value) headers[name] = (Array.isArray(value) ? value.join(', ') : value).slice(0, 256);
  }
  return headers;
}

export function consensusErrorDetails(error: unknown, status?: number) {
  // FetchError.message/stack may contain the authenticated URL or response body.
  const value = error as { name?: unknown; code?: unknown; type?: unknown } | null;
  const safeToken = (token: unknown) =>
    typeof token === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(token) ? token : undefined;
  return {
    name: safeToken(value?.name) ?? 'UnknownError',
    code: safeToken(value?.code),
    type: safeToken(value?.type),
    status,
  };
}

interface HttpObserver {
  requestGroupId: string;
  groupStartedAt?: number;
  onFallback?(): void;
  onResponse(response: IncomingMessage): void;
  onError(error: unknown): void;
}

export const consensusHttpObserver = new AsyncLocalStorage<HttpObserver>();

// FetchService 1.4.0 can turn non-2xx responses into HttpException (and retry)
// before our override sees the Response. Node 24 + node-fetch 2 use native
// http/https; capture headers at that boundary, without changing retries,
// reading the body, replacing fetch, or enabling logging for unrelated clients.
const observers = new WeakMap<ClientRequest, HttpObserver>();

channel('http.client.request.created').subscribe((message) => {
  const observer = consensusHttpObserver.getStore();
  if (observer) observers.set((message as { request: ClientRequest }).request, observer);
});

channel('http.client.response.finish').subscribe((message) => {
  const { request, response } = message as { request: ClientRequest; response: IncomingMessage };
  try {
    observers.get(request)?.onResponse(response);
  } catch {
    // A diagnostic subscriber must never crash the HTTP client.
  }
});

channel('http.client.request.error').subscribe((message) => {
  const { request, error } = message as { request: ClientRequest; error: unknown };
  try {
    observers.get(request)?.onError(error);
  } catch {
    // Diagnostics are best effort and must never affect the request.
  }
});
