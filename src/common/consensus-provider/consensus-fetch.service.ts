import { HttpException, Inject, Injectable } from '@nestjs/common';
import { LOGGER_PROVIDER, LoggerService } from '@lido-nestjs/logger';
import { FetchModuleOptions, FetchService, RequestInfo } from '@lido-nestjs/fetch';
import { MiddlewareService } from '@lido-nestjs/middleware';
import { AbortController } from 'node-abort-controller';
import { Headers, RequestInit, Response } from 'node-fetch';
import { AbortSignal } from 'node-fetch/externals';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Readable } from 'node:stream';
import { APP_USER_AGENT } from 'app/app.constants';
import { ConfigService } from 'common/config';
import { PrometheusService } from 'common/prometheus';
import { RPC_NETWORK_NAME } from 'common/prometheus/prometheus.constants';
import {
  normalizeConsensusApiPath,
  normalizeRpcProvider,
  toResponseCodeClass,
} from 'common/prometheus/rpc-metrics.util';
import { CONSENSUS_REQUEST_TIMEOUT } from './consensus-provider.constants';
import {
  consensusEndpoint,
  consensusErrorDetails,
  consensusHttpObserver,
  consensusOperation,
  consensusResponseHeaders,
  elapsedMs,
  providerHost,
  requestedProviderIds,
} from './consensus-diagnostics';

@Injectable()
export class ConsensusFetchService extends FetchService {
  private readonly observedResponses = new WeakSet<Response>();

  constructor(
    options: FetchModuleOptions,
    middlewareService: MiddlewareService<Promise<Response>>,
    @Inject(LOGGER_PROVIDER) protected readonly logger: LoggerService,
    protected readonly configService: ConfigService,
    protected readonly prometheusService: PrometheusService,
  ) {
    super(options, middlewareService);
  }

  /**
   * Adds timeout to the source method of fetch service, and records the standard
   * RPC metrics policy set (in addition to the legacy `clApiRequestDuration`, which
   * stays wired via the middleware in consensus-fetch.module.ts).
   */
  protected async request(url: RequestInfo, init?: RequestInit, attempt = 0) {
    const controller = new AbortController();
    const { signal } = controller;
    const headers = new Headers(init?.headers);
    headers.set('User-Agent', APP_USER_AGENT);

    const endpoint = consensusEndpoint(String(url));
    const operation = consensusOperation.getStore();
    const requestId = randomUUID();
    const parent = attempt > 0 ? consensusHttpObserver.getStore() : undefined;
    const requestGroupId = parent?.requestGroupId ?? requestId;
    const fullUrl = this.resolveFullUrl(url, attempt);
    const provider = normalizeRpcProvider(providerHost(fullUrl));
    const context = {
      service: 'consensus_fetch_service',
      ...operation,
      requestId,
      requestGroupId,
      endpoint,
      httpMethod: init?.method ?? 'GET',
      provider,
      requestedProviderIds: requestedProviderIds(fullUrl),
      httpAttempt: attempt + 1,
    };
    // Heavy state/validator requests and operation-scoped requests are visible
    // at the default INFO level. Routine polling successes remain DEBUG.
    const verbose = Boolean(operation) || endpoint.includes('/states/');
    const logProgress = (message: string, details: Record<string, unknown>) => {
      if (verbose) this.logger.log(message, details);
      else this.logger.debug(message, details);
    };
    const startedAt = Date.now();
    const started = performance.now();
    let headersAt: number | undefined;
    let responseStatus: number | undefined;
    let responseHeaders: Record<string, string> = {};
    const groupStartedAt = parent?.groupStartedAt ?? started;
    let timedOut = false;
    let fallbackStarted = false;
    parent?.onFallback?.();
    const phase = () =>
      fallbackStarted ? 'provider_fallback' : headersAt === undefined ? 'waiting_for_headers' : 'reading_response';
    const responseContext = () => ({
      ...context,
      responseStatus,
      responseHeaders,
      headersDurationMs: headersAt === undefined ? undefined : Math.round(headersAt - started),
    });

    logProgress('Consensus CL request started', { ...context, timeoutMs: CONSENSUS_REQUEST_TIMEOUT });
    const timeout = setTimeout(() => {
      timedOut = true;
      this.logger.warn('Consensus CL request timeout', {
        ...responseContext(),
        durationMs: elapsedMs(started),
        phase: phase(),
        timeoutMs: CONSENSUS_REQUEST_TIMEOUT,
      });
      controller.abort();
    }, CONSENSUS_REQUEST_TIMEOUT);
    // Useful when the pod is killed before end/error can be emitted.
    const progress = verbose
      ? setInterval(() => {
          this.logger.log('Consensus CL request still in progress', {
            ...responseContext(),
            durationMs: elapsedMs(started),
            phase: phase(),
          });
        }, 30_000)
      : undefined;
    progress?.unref();
    const clearTimers = () => {
      clearTimeout(timeout);
      if (progress) clearInterval(progress);
    };

    const apiLabels = {
      network: RPC_NETWORK_NAME,
      layer: 'cl',
      chain_id: String(this.configService.get('CHAIN_ID')),
      provider,
    };
    const method = normalizeConsensusApiPath(endpoint);
    const requestPayloadBytes = init?.body ? Buffer.byteLength(String(init.body)) : 0;

    const recordHeaders = (status: number, safeHeaders: Record<string, string>) => {
      headersAt = performance.now();
      responseStatus = status;
      responseHeaders = safeHeaders;
      const details = responseContext();
      if (status >= 400) this.logger.warn('Consensus CL HTTP error response', details);
      else logProgress('Consensus CL response headers received', details);
    };

    let result: Response;
    try {
      result = await consensusHttpObserver.run(
        {
          requestGroupId,
          groupStartedAt,
          onFallback: () => {
            fallbackStarted = true;
          },
          onResponse: (response) =>
            recordHeaders(response.statusCode, consensusResponseHeaders((name) => response.headers[name])),
          onError: (error) =>
            this.logger.warn('Consensus CL transport error', {
              ...responseContext(),
              durationMs: elapsedMs(started),
              timedOut,
              error: consensusErrorDetails(error),
            }),
        },
        () =>
          super.request(
            url,
            {
              ...init,
              headers,
              signal: signal as AbortSignal,
            },
            attempt,
          ),
      );
    } catch (error) {
      clearTimers();
      const status = error instanceof HttpException ? error.getStatus() : undefined;
      this.observeBeaconApiMetrics(apiLabels, method, requestPayloadBytes, startedAt, {
        result: 'fail',
        responseCode: toResponseCodeClass(status),
        responsePayloadBytes: 0,
      });
      this.logger.warn('Consensus CL request failed', {
        ...responseContext(),
        durationMs: elapsedMs(started),
        timedOut,
        requestGroupDurationMs: elapsedMs(groupStartedAt),
        error: consensusErrorDetails(error, status),
      });
      throw error;
    }

    this.observeBeaconApiMetrics(apiLabels, method, requestPayloadBytes, startedAt, {
      result: 'success',
      responseCode: toResponseCodeClass(result.status),
      responsePayloadBytes: Number(result.headers.get('content-length')) || 0,
    });

    // The base client recursively calls this.request for provider fallback.
    // Instrument the returned body only in the innermost successful attempt.
    if (this.observedResponses.has(result)) {
      clearTimers();
      logProgress('Consensus CL request recovered via fallback', {
        ...responseContext(),
        durationMs: elapsedMs(started),
      });
      return result;
    }
    this.observedResponses.add(result);

    // Also works if the HTTP transport does not emit native diagnostics.
    if (headersAt === undefined) {
      recordHeaders(result.status, consensusResponseHeaders((name) => result.headers.get(name)));
    }

    let finished = false;
    const finish = (outcome: 'completed' | 'stream_error' | 'premature_close', error?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimers();
      const details = {
        ...responseContext(),
        durationMs: elapsedMs(started),
        streamDurationMs: elapsedMs(headersAt),
        requestGroupDurationMs: elapsedMs(groupStartedAt),
        timedOut,
        outcome,
      };
      if (outcome === 'completed') {
        logProgress('Consensus CL response stream completed', details);
      } else {
        this.logger.error('Consensus CL response stream failed', {
          ...details,
          error: error === undefined ? undefined : consensusErrorDetails(error),
        });
      }
    };

    // Do not add a data listener: that would put the stream into flowing mode
    // before the JSON parser attaches and can lose data or change backpressure.
    const body = result.body as Readable | null;
    if (!body || body.readableEnded) {
      finish('completed');
    } else if (body.destroyed) {
      finish('premature_close');
    } else {
      body.once('error', (error) => finish('stream_error', error));
      body.once('end', () => finish('completed'));
      body.once('close', () => finish(body.readableEnded ? 'completed' : 'premature_close'));
    }

    return result;
  }

  // Keep the library's existing path-joining behavior, including the REST
  // credential/network prefix. Base URL query parameters must be appended
  // after the full Beacon API path, not before it.
  protected getUrl(baseUrl: string, url: RequestInfo) {
    if (
      !baseUrl?.includes('?') ||
      typeof url !== 'string' ||
      /^[a-z][a-z0-9+.-]*:|^\/\//i.test(url)
    ) {
      return super.getUrl(baseUrl, url);
    }

    const baseSearch = new URL(baseUrl).search;
    if (!baseSearch) return super.getUrl(baseUrl, url);

    // Keep the original path and trailing-slash behavior of the base client.
    const baseWithoutQuery = baseUrl.slice(0, baseUrl.indexOf('?'));
    const joined = super.getUrl(baseWithoutQuery, url);
    if (typeof joined !== 'string') return joined;

    const full = new URL(joined);
    // Keep endpoint-specific query parameters (e.g. id/status) and preserve
    // repeated parameters. Request parameters take precedence over defaults.
    const requestKeys = new Set(full.searchParams.keys());
    new URLSearchParams(baseSearch).forEach((value, key) => {
      if (!requestKeys.has(key)) full.searchParams.append(key, value);
    });
    return full.toString();
  }

  // Mirrors FetchService's own base-URL resolution (protected getBaseUrl/getUrl) so the
  // `provider` label reflects the connection this attempt actually used.
  private resolveFullUrl(url: RequestInfo, attempt: number): string {
    const baseUrl = this.getBaseUrl(attempt + 1);
    const fullUrl = this.getUrl(baseUrl, url);
    return typeof fullUrl === 'string' ? fullUrl : '';
  }

  private observeBeaconApiMetrics(
    apiLabels: { network: string; layer: string; chain_id: string; provider: string },
    method: string,
    requestPayloadBytes: number,
    startedAt: number,
    outcome: { result: 'success' | 'fail'; responseCode: string; responsePayloadBytes: number },
  ): void {
    this.prometheusService.httpRpcRequestsTotal.inc({
      ...apiLabels,
      batched: 'false',
      response_code: outcome.responseCode,
      result: outcome.result,
    });
    this.prometheusService.httpRpcBatchSize.observe(apiLabels, 1);
    this.prometheusService.httpRpcResponseSeconds.observe(apiLabels, (Date.now() - startedAt) / 1000);
    this.prometheusService.httpRpcRequestPayloadBytes.observe(apiLabels, requestPayloadBytes);
    if (outcome.responsePayloadBytes > 0) {
      this.prometheusService.httpRpcResponsePayloadBytes.observe(apiLabels, outcome.responsePayloadBytes);
    }
    this.prometheusService.rpcRequestTotal.inc({
      ...apiLabels,
      method,
      result: outcome.result,
      rpc_error_code: '',
    });
  }
}
