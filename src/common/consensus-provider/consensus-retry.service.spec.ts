jest.mock('common/config/config.service', () => ({ ConfigService: class {} }));
jest.mock('common/prometheus/prometheus.service', () => ({ PrometheusService: class {} }));

import { HttpException } from '@nestjs/common';
import { ConsensusRetryService } from './consensus-retry.service';
import { consensusOperation } from './consensus-diagnostics';

describe('ConsensusRetryService diagnostics', () => {
  const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const retries = jest.fn();
  const exhausted = jest.fn();
  const service = new ConsensusRetryService(
    { get: (name: string) => (name === 'CL_STREAM_RETRY_ATTEMPTS' ? 2 : 0) } as any,
    logger as any,
    {
      clApiRetriesTotal: { labels: () => ({ inc: retries }) },
      clApiRetryExhaustedTotal: { labels: () => ({ inc: exhausted }) },
    } as any,
  );

  beforeEach(() => jest.clearAllMocks());

  it('correlates attempts and logs end-to-end operation completion after the retry', async () => {
    const contexts = [];
    const result = await service.execute(
      'get_state_sweep_data',
      async () => {
        const context = consensusOperation.getStore();
        contexts.push(context);
        if (context.streamAttempt === 1) throw new HttpException('Http Exception', 503);
        return 'parsed';
      },
      'head',
    );
    expect(result).toBe('parsed');
    expect(contexts).toHaveLength(2);
    expect(contexts[0].operationId).toBe(contexts[1].operationId);
    expect(contexts.map((ctx) => ctx.streamAttempt)).toEqual([1, 2]);
    expect(logger.warn).toHaveBeenCalledWith(
      'Consensus stream operation failed, retrying',
      expect.objectContaining({
        operationId: contexts[0].operationId,
        stateId: 'head',
        error: expect.objectContaining({ status: 503 }),
      }),
    );
    expect(logger.log).toHaveBeenCalledWith(
      'Consensus stream operation completed',
      expect.objectContaining({
        operationId: contexts[0].operationId,
        streamAttempt: 2,
        durationMs: expect.any(Number),
      }),
    );
    expect(retries).toHaveBeenCalledTimes(1);
    expect(exhausted).not.toHaveBeenCalled();
  });

  it('logs the terminal attempt and rethrows the same error', async () => {
    const error = new HttpException('Http Exception', 504);
    await expect(
      service.execute(
        'get_state_sweep_data',
        async () => {
          throw error;
        },
        'head',
      ),
    ).rejects.toBe(error);
    expect(logger.error).toHaveBeenCalledWith(
      'Consensus stream operation exhausted retries',
      expect.objectContaining({ streamAttempt: 2, error: expect.objectContaining({ status: 504 }) }),
    );
    expect(exhausted).toHaveBeenCalledTimes(1);
  });
});
