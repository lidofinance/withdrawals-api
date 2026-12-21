import { Test, TestingModule } from '@nestjs/testing';
import { ConsensusService as ConsensusProviderService } from '@lido-nestjs/consensus';
import { Readable } from 'stream';
import { LOGGER_PROVIDER } from '@lido-nestjs/logger';
import { HttpException } from '@nestjs/common';
import { ConsensusClientService } from './consensus-client.service';
import { ConsensusRetryService } from './consensus-retry.service';
import { SpecService } from 'common/spec/spec.service';

describe('ConsensusClientService', () => {
  let moduleRef: TestingModule;
  let service: ConsensusClientService;
  let consensusProviderService: ConsensusProviderService;
  const logger = { log: jest.fn(), error: jest.fn() };

  beforeEach(async () => {
    moduleRef = await Test.createTestingModule({
      providers: [
        ConsensusClientService,
        { provide: LOGGER_PROVIDER, useValue: logger },
        {
          provide: ConsensusRetryService,
          useValue: { execute: jest.fn(async (_operation, callback) => callback()) },
        },
        {
          provide: SpecService,
          useValue: { isGlamsterdamReleasedAtSlot: jest.fn((slot: number) => slot >= 3200) },
        },
        {
          provide: ConsensusProviderService,
          useValue: {
            fetch: jest.fn(),
            fetchStream: jest.fn(),
          },
        },
      ],
    }).compile();

    service = moduleRef.get<ConsensusClientService>(ConsensusClientService);
    consensusProviderService = moduleRef.get<ConsensusProviderService>(ConsensusProviderService);
  });

  afterEach(async () => {
    await moduleRef.close();
    jest.resetAllMocks();
  });

  it('counts exited builders from the dedicated builders endpoint', async () => {
    jest
      .spyOn(consensusProviderService, 'fetchStream')
      .mockResolvedValueOnce(
        Readable.from([
          JSON.stringify({
            data: {
              slot: '3200',
              builder_pending_withdrawals: [{}, {}],
            },
          }),
        ]) as any,
      )
      .mockResolvedValueOnce(
        Readable.from([
          JSON.stringify({
            data: [
              { index: '0', status: 'active', builder: { balance: '1', withdrawable_epoch: '100' } },
              { index: '1', status: 'active', builder: { balance: '1', withdrawable_epoch: '101' } },
              { index: '2', status: 'active', builder: { balance: '0', withdrawable_epoch: '99' } },
            ],
          }),
        ]) as any,
      );
    const retryService = moduleRef.get<ConsensusRetryService>(ConsensusRetryService);
    jest.spyOn(retryService, 'execute').mockImplementation(async (_operation, callback) => callback() as any);

    await expect(service.getStateSweepData('head', 100)).resolves.toEqual({
      slot: '3200',
      builder_pending_withdrawals_count: 2,
      exited_builder_withdrawals_count: 1,
    });
    expect(consensusProviderService.fetchStream).toHaveBeenNthCalledWith(2, '/eth/v1/beacon/states/3200/builders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
  });

  it.each([99, 100, 101])('does not request builders for a pre-fork state at wall-clock epoch %i', async (epoch) => {
    const fetchStreamSpy = jest.spyOn(consensusProviderService, 'fetchStream').mockResolvedValue(
      Readable.from([
        JSON.stringify({
          data: {
            slot: '3199',
            next_withdrawal_validator_index: '42',
          },
        }),
      ]) as any,
    );
    const retryService = moduleRef.get<ConsensusRetryService>(ConsensusRetryService);
    jest.spyOn(retryService, 'execute').mockImplementation(async (_operation, callback) => callback() as any);

    await expect(service.getStateSweepData('head', epoch)).resolves.toEqual({
      slot: '3199',
      next_withdrawal_validator_index: '42',
      builder_pending_withdrawals_count: 0,
      exited_builder_withdrawals_count: 0,
    });
    expect(fetchStreamSpy).toHaveBeenCalledTimes(1);
    expect(moduleRef.get(SpecService).isGlamsterdamReleasedAtSlot).toHaveBeenCalledWith(3199);
  });

  it.each([
    ['invalid balance', JSON.stringify({ data: [{ builder: { balance: 'invalid', withdrawable_epoch: '100' } }] })],
    ['missing builder', JSON.stringify({ data: [{}] })],
    ['truncated JSON', '{"data":['],
  ])('rejects %s so the caller can retry and closes the source', async (_description, response) => {
    const buildersStream = Readable.from([response]);
    jest
      .spyOn(consensusProviderService, 'fetchStream')
      .mockResolvedValueOnce(Readable.from(['{"data":{"slot":"3200"}}']) as any)
      .mockResolvedValueOnce(buildersStream as any);
    const retryService = moduleRef.get<ConsensusRetryService>(ConsensusRetryService);
    jest.spyOn(retryService, 'execute').mockImplementation(async (_operation, callback) => callback() as any);

    await expect(service.getStateSweepData('head', 100)).rejects.toThrow();
    expect(buildersStream.destroyed).toBe(true);
    expect(logger.error).toHaveBeenCalledWith(
      'Consensus state stream processing failed',
      expect.objectContaining({ stage: 'builders', phase: 'parse', endpoint: '/eth/v1/beacon/states/3200/builders' }),
    );
  });

  it('identifies failed beacon state HTTP fetches and retains the original error', async () => {
    const error = new HttpException('Http Exception', 503);
    jest.spyOn(consensusProviderService, 'fetchStream').mockRejectedValue(error);
    await expect(service.getStateSweepData('head', 100)).rejects.toBe(error);
    expect(logger.error).toHaveBeenCalledWith(
      'Consensus state stream processing failed',
      expect.objectContaining({
        stage: 'beacon_state',
        endpoint: '/eth/v2/debug/beacon/states/head',
        phase: 'fetch',
        durationMs: expect.any(Number),
        error: expect.objectContaining({ status: 503 }),
      }),
    );
  });

  it('distinguishes malformed beacon state JSON from an HTTP fetch failure', async () => {
    jest.spyOn(consensusProviderService, 'fetchStream').mockResolvedValue(Readable.from(['{"data":{"slot":']) as any);
    await expect(service.getStateSweepData('head', 100)).rejects.toThrow();
    expect(logger.error).toHaveBeenCalledWith(
      'Consensus state stream processing failed',
      expect.objectContaining({ stage: 'beacon_state', phase: 'parse', endpoint: '/eth/v2/debug/beacon/states/head' }),
    );
  });

  it('logs parse completion only after a successfully consumed beacon state', async () => {
    jest
      .spyOn(consensusProviderService, 'fetchStream')
      .mockResolvedValue(Readable.from(['{"data":{"slot":"3199","next_withdrawal_validator_index":"42"}}']) as any);
    await service.getStateSweepData('head', 100);
    expect(logger.log).toHaveBeenCalledWith(
      'Consensus state stream parsed',
      expect.objectContaining({
        stage: 'beacon_state',
        durationMs: expect.any(Number),
        parseDurationMs: expect.any(Number),
      }),
    );
    expect(logger.log).toHaveBeenCalledWith('Consensus beacon state parsed', expect.objectContaining({ slot: '3199' }));
  });

  it('fetches pending consolidations for the given state', async () => {
    const pendingConsolidations = [{ source_index: '11', target_index: '999' }];
    jest.spyOn(consensusProviderService, 'fetch').mockResolvedValue({ data: pendingConsolidations } as any);

    await expect(service.getPendingConsolidations('3200')).resolves.toEqual(pendingConsolidations);
    expect(consensusProviderService.fetch).toHaveBeenCalledWith('/eth/v1/beacon/states/3200/pending_consolidations');
  });

  it('rejects a malformed pending consolidations response instead of treating it as empty', async () => {
    jest.spyOn(consensusProviderService, 'fetch').mockResolvedValue({} as any);

    await expect(service.getPendingConsolidations('head')).rejects.toThrow('malformed pending_consolidations');
  });
});
