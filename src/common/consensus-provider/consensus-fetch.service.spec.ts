jest.mock('common/config', () => ({ ConfigService: class {} }));

import { FetchService } from '@lido-nestjs/fetch';
import { HttpException } from '@nestjs/common';
import { PassThrough } from 'node:stream';
import { Headers } from 'node-fetch';
import { ConsensusFetchService } from './consensus-fetch.service';
import { consensusHttpObserver, consensusOperation } from './consensus-diagnostics';
import { CONSENSUS_REQUEST_TIMEOUT } from './consensus-provider.constants';

describe('ConsensusFetchService diagnostics', () => {
  const metric = () => ({ inc: jest.fn(), observe: jest.fn() });
  const logger = { log: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const path = '/eth/v2/debug/beacon/states/head';
  const baseUrl = 'https://consensus.example/secret-key?token=secret-token';

  const createService = (configuredBaseUrl = baseUrl) =>
    new ConsensusFetchService(
      { baseUrls: [configuredBaseUrl] } as never,
      {} as never,
      logger as never,
      { get: jest.fn().mockReturnValue(1) } as never,
      {
        httpRpcRequestsTotal: metric(),
        httpRpcBatchSize: metric(),
        httpRpcResponseSeconds: metric(),
        httpRpcRequestPayloadBytes: metric(),
        httpRpcResponsePayloadBytes: metric(),
        rpcRequestTotal: metric(),
      } as never,
    ) as unknown as {
      request: (url: string, init?: object, attempt?: number) => Promise<unknown>;
      getUrl: (base: string, path: string) => string;
    };

  const makeResponse = (body: PassThrough) =>
    ({
      status: 200,
      url: baseUrl,
      headers: new Headers({
        'x-drpc-trace-id': 'drpc-test-id',
        'x-alchemy-trace-id': 'alchemy-test-id',
        'x-drpc-key': 'sensitive-key',
        'set-cookie': 'sensitive-cookie',
        'content-length': '123',
      }),
      body,
    }) as never;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('builds the REST Beacon URL with provider_ids following the endpoint path', () => {
    const base = 'https://lb.drpc.org/rest/fixture-key/eth-beacon-chain-hoodi?provider_ids=drpc-core';
    expect(createService().getUrl(base, '/eth/v1/beacon/genesis')).toBe(
      'https://lb.drpc.org/rest/fixture-key/eth-beacon-chain-hoodi/eth/v1/beacon/genesis?provider_ids=drpc-core',
    );
  });

  it('retains both endpoint parameters and provider selectors', () => {
    const base = 'https://lb.drpc.org/rest/fixture-key/eth-beacon-chain-hoodi?provider_ids=drpc-core';
    const result = new URL(createService().getUrl(base, '/eth/v1/beacon/states/head/validators?id=1&id=2'));
    expect(result.pathname).toBe('/rest/fixture-key/eth-beacon-chain-hoodi/eth/v1/beacon/states/head/validators');
    expect(result.searchParams.getAll('id')).toEqual(['1', '2']);
    expect(result.searchParams.get('provider_ids')).toBe('drpc-core');
  });

  it('does not change base path resolution when the base URL has no query', () => {
    const base = 'https://lb.drpc.org/rest/fixture-key/eth-beacon-chain-hoodi';
    const endpoint = '/eth/v1/beacon/genesis';
    expect(createService().getUrl(base, endpoint)).toBe(
      'https://lb.drpc.org/rest/fixture-key/eth-beacon-chain-hoodi/eth/v1/beacon/genesis',
    );
  });

  it('logs the selected provider filter without exposing the REST key', async () => {
    const base = 'https://lb.drpc.org/rest/fixture-key/eth-beacon-chain-hoodi?provider_ids=drpc-core';
    const body = new PassThrough();
    jest.spyOn(FetchService.prototype as any, 'request').mockResolvedValue(makeResponse(body));
    await createService(base).request(path);
    expect(logger.log).toHaveBeenCalledWith(
      'Consensus CL request started',
      expect.objectContaining({ requestedProviderIds: 'drpc-core', provider: 'drpc.org' }),
    );
    body.emit('end');
    expect(JSON.stringify(logger.log.mock.calls)).not.toContain('fixture-key');
  });

  it('records headers and full stream completion under the same request ID, without consuming the stream', async () => {
    const body = new PassThrough();
    jest.spyOn(FetchService.prototype as any, 'request').mockResolvedValue(makeResponse(body));

    await consensusOperation.run(
      { operationId: 'operation-id', operation: 'get_state_sweep_data', streamAttempt: 2, stateId: 'head' },
      () => createService().request(path, { headers: { Authorization: 'Bearer sensitive-token' } }),
    );

    expect(body.listenerCount('data')).toBe(0);
    expect(jest.getTimerCount()).toBe(2);
    expect(logger.log).toHaveBeenCalledWith(
      'Consensus CL response headers received',
      expect.objectContaining({
        operationId: 'operation-id',
        streamAttempt: 2,
        endpoint: path,
        responseStatus: 200,
        responseHeaders: {
          'x-drpc-trace-id': 'drpc-test-id',
          'x-alchemy-trace-id': 'alchemy-test-id',
          'content-length': '123',
        },
      }),
    );
    expect(logger.log.mock.calls.some(([message]) => message === 'Consensus CL response stream completed')).toBe(false);

    body.emit('end');
    body.emit('close');
    expect(jest.getTimerCount()).toBe(0);

    const started = logger.log.mock.calls.find(([message]) => message === 'Consensus CL request started')[1];
    expect(logger.log).toHaveBeenCalledWith(
      'Consensus CL response stream completed',
      expect.objectContaining({
        requestId: started.requestId,
        headersDurationMs: expect.any(Number),
        streamDurationMs: expect.any(Number),
        requestGroupDurationMs: expect.any(Number),
        durationMs: expect.any(Number),
        outcome: 'completed',
      }),
    );
    const recorded = JSON.stringify(logger.log.mock.calls);
    for (const secret of ['secret-key', 'secret-token', 'sensitive-key', 'sensitive-cookie', 'sensitive-token']) {
      expect(recorded).not.toContain(secret);
    }
  });

  it('retains HTTP status and provider IDs even if the base client throws away the response', async () => {
    const failure = new HttpException('Http Exception', 429);
    jest.spyOn(FetchService.prototype as any, 'request').mockImplementation(async () => {
      consensusHttpObserver.getStore().onResponse({
        statusCode: 429,
        headers: { 'x-drpc-trace-id': 'trace-429', 'retry-after': '5', authorization: 'sensitive-token' },
      } as any);
      throw failure;
    });
    await expect(createService().request(path)).rejects.toBe(failure);
    expect(jest.getTimerCount()).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(
      'Consensus CL HTTP error response',
      expect.objectContaining({
        responseStatus: 429,
        responseHeaders: { 'x-drpc-trace-id': 'trace-429', 'retry-after': '5' },
      }),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'Consensus CL request failed',
      expect.objectContaining({
        responseStatus: 429,
        error: expect.objectContaining({ status: 429 }),
        durationMs: expect.any(Number),
      }),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('sensitive-token');
  });

  it('clears timers on a request failure before headers and never logs the authenticated URL', async () => {
    const error = Object.assign(new Error('request to ' + baseUrl + ' failed'), { code: 'ECONNRESET' });
    jest.spyOn(FetchService.prototype as any, 'request').mockRejectedValue(error);
    await expect(createService().request(path)).rejects.toBe(error);
    expect(jest.getTimerCount()).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(
      'Consensus CL request failed',
      expect.objectContaining({ error: expect.objectContaining({ code: 'ECONNRESET' }) }),
    );
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret-key');
  });

  it.each(['error', 'close'])('logs an incomplete stream once on %s and clears timers', async (event) => {
    const body = new PassThrough();
    jest.spyOn(FetchService.prototype as any, 'request').mockResolvedValue(makeResponse(body));
    await createService().request(path);
    if (event === 'error') body.emit('error', new Error('truncated stream'));
    body.emit('close');

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      'Consensus CL response stream failed',
      expect.objectContaining({ outcome: event === 'error' ? 'stream_error' : 'premature_close' }),
    );
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does not duplicate stream observers when the underlying client recursively falls back', async () => {
    const body = new PassThrough();
    const service = createService();
    const spy = jest.spyOn(FetchService.prototype as any, 'request');
    spy.mockImplementationOnce(async () => service.request(path, {}, 1)).mockResolvedValueOnce(makeResponse(body));
    await service.request(path);
    expect(body.listenerCount('end')).toBe(1);
    expect(jest.getTimerCount()).toBe(2);
    body.emit('end');
    expect(jest.getTimerCount()).toBe(0);
    expect(
      logger.log.mock.calls.filter(([message]) => message === 'Consensus CL response stream completed'),
    ).toHaveLength(1);
    const starts = logger.log.mock.calls.filter(([message]) => message === 'Consensus CL request started');
    expect(starts[0][1].requestGroupId).toBe(starts[1][1].requestGroupId);
    expect(starts[0][1].requestId).not.toBe(starts[1][1].requestId);
  });

  it('logs timeout while the response is being consumed and aborts the request', async () => {
    const body = new PassThrough();
    let signal: { aborted: boolean };
    jest.spyOn(FetchService.prototype as any, 'request').mockImplementation(async (_url, init) => {
      signal = (init as { signal: { aborted: boolean } }).signal;
      return makeResponse(body);
    });
    await createService().request(path);
    jest.advanceTimersByTime(CONSENSUS_REQUEST_TIMEOUT);
    expect(signal.aborted).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(
      'Consensus CL request timeout',
      expect.objectContaining({ phase: 'reading_response', timeoutMs: CONSENSUS_REQUEST_TIMEOUT }),
    );
    body.emit('close');
    expect(logger.error).toHaveBeenCalledWith(
      'Consensus CL response stream failed',
      expect.objectContaining({ timedOut: true, outcome: 'premature_close' }),
    );
    expect(jest.getTimerCount()).toBe(0);
  });

  it('logs in-progress state requests and stops progress on completion', async () => {
    const body = new PassThrough();
    jest.spyOn(FetchService.prototype as any, 'request').mockResolvedValue(makeResponse(body));
    await createService().request(path);
    jest.advanceTimersByTime(30_000);
    expect(logger.log).toHaveBeenCalledWith(
      'Consensus CL request still in progress',
      expect.objectContaining({ phase: 'reading_response' }),
    );
    body.emit('end');
    const logged = logger.log.mock.calls.length;
    jest.advanceTimersByTime(60_000);
    expect(logger.log.mock.calls.length).toBe(logged);
  });
});
