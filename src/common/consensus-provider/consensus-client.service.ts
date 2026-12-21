import { ConsensusService as ConsensusProviderService } from '@lido-nestjs/consensus';
import { BigNumber } from '@ethersproject/bignumber';
import { HttpException, Inject, Injectable } from '@nestjs/common';
import { LOGGER_PROVIDER, LoggerService } from '@lido-nestjs/logger';
import { performance } from 'node:perf_hooks';
import { consensusErrorDetails, consensusOperation, elapsedMs } from './consensus-diagnostics';
import { chain } from 'stream-chain';
import { parser } from 'stream-json';
import { pick } from 'stream-json/filters/Pick';
import { streamArray } from 'stream-json/streamers/StreamArray';
import { processJsonStreamBeaconState } from './utils/process-json-stream-beacon-state';
import {
  BeaconStateSweepData,
  IndexedBuilder,
  PendingConsolidation,
  PendingPartialWithdrawal,
} from './consensus-provider.types';
import {
  API_GET_PENDING_CONSOLIDATIONS_URL,
  API_GET_PENDING_PARTIAL_WITHDRAWALS_URL,
  API_GET_STATE_BUILDERS_URL,
  API_GET_STATE_URL,
} from './consensus-provider.constants';
import { ConsensusRetryService } from './consensus-retry.service';
import { SpecService } from 'common/spec/spec.service';

@Injectable()
export class ConsensusClientService {
  constructor(
    protected readonly consensusService: ConsensusProviderService,
    protected readonly consensusRetryService: ConsensusRetryService,
    protected readonly specService: SpecService,
    @Inject(LOGGER_PROVIDER) protected readonly logger: LoggerService,
  ) {}

  public async getStateSweepData(stateId: string, currentEpoch: number): Promise<BeaconStateSweepData> {
    return this.consensusRetryService.execute(
      'get_state_sweep_data',
      async () => {
        const endpoint = API_GET_STATE_URL(stateId);
        const result = await this.processStream(
          'beacon_state',
          endpoint,
          () => this.consensusService.fetchStream(endpoint),
          processJsonStreamBeaconState,
        );
        this.logger.log('Consensus beacon state parsed', {
          service: 'consensus_client_service',
          ...consensusOperation.getStore(),
          endpoint,
          slot: result.slot,
          hasNextWithdrawalValidatorIndex: result.next_withdrawal_validator_index !== undefined,
        });

        const builder_pending_withdrawals_count = result.builder_pending_withdrawals?.length ?? 0;
        delete result.builder_pending_withdrawals;

        // Head can still be pre-fork after the wall-clock fork epoch has started.
        const isGlamsterdam = this.specService.isGlamsterdamReleasedAtSlot(Number(result.slot));
        const exited_builder_withdrawals_count = isGlamsterdam
          ? await this.getExitedBuilderWithdrawalsCount(result.slot, currentEpoch)
          : 0;

        return {
          ...result,
          builder_pending_withdrawals_count,
          exited_builder_withdrawals_count,
        };
      },
      stateId,
    );
  }

  /**
   * The builders endpoint provides the builder registry without retaining it in
   * the much larger debug beacon-state object. Count matching builders as they stream.
   */
  private async getExitedBuilderWithdrawalsCount(stateId: string, currentEpoch: number): Promise<number> {
    const endpoint = API_GET_STATE_BUILDERS_URL(stateId);
    return this.processStream(
      'builders',
      endpoint,
      () =>
        this.consensusService.fetchStream(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        }),
      async (buildersStream) => {
        const pipeline = chain([buildersStream as any, parser(), pick({ filter: 'data' }), streamArray()]);
        let count = 0;

        try {
          for await (const { value } of pipeline) {
            const builder = (value as IndexedBuilder).builder;
            if (BigNumber.from(builder.balance).gt(0) && BigNumber.from(builder.withdrawable_epoch).lte(currentEpoch)) {
              count++;
            }
          }
          return count;
        } finally {
          pipeline.destroy();
          pipeline.streams.forEach((stream) => stream.destroy());
        }
      },
    );
  }

  // Distinguish a failed HTTP fetch from a failed/incomplete JSON parse. The
  // operation timer includes both the response stream and local processing.
  private async processStream<S, T>(
    stage: string,
    endpoint: string,
    fetchStream: () => Promise<S>,
    process: (stream: S) => Promise<T>,
  ): Promise<T> {
    const context = { service: 'consensus_client_service', ...consensusOperation.getStore(), endpoint, stage };
    const startedAt = performance.now();
    let parseStartedAt: number | undefined;
    this.logger.log('Consensus state stream requested', context);
    try {
      const stream = await fetchStream();
      parseStartedAt = performance.now();
      this.logger.log('Consensus state stream parsing started', {
        ...context,
        fetchDurationMs: Math.round(parseStartedAt - startedAt),
      });
      const result = await process(stream);
      this.logger.log('Consensus state stream parsed', {
        ...context,
        durationMs: elapsedMs(startedAt),
        parseDurationMs: elapsedMs(parseStartedAt),
      });
      return result;
    } catch (error) {
      const status = error instanceof HttpException ? error.getStatus() : undefined;
      this.logger.error('Consensus state stream processing failed', {
        ...context,
        phase: parseStartedAt === undefined ? 'fetch' : 'parse',
        durationMs: elapsedMs(startedAt),
        parseDurationMs: parseStartedAt === undefined ? undefined : elapsedMs(parseStartedAt),
        error: consensusErrorDetails(error, status),
      });
      throw error;
    }
  }

  public async getPendingPartialWithdrawals(stateId: string): Promise<PendingPartialWithdrawal[]> {
    const result = await this.consensusService.fetch<{
      data?: PendingPartialWithdrawal[];
    }>(API_GET_PENDING_PARTIAL_WITHDRAWALS_URL(stateId));

    return result.data ?? [];
  }

  public async getPendingConsolidations(stateId: string): Promise<PendingConsolidation[]> {
    return this.consensusRetryService.execute(
      'get_pending_consolidations',
      async () => {
        const result = await this.consensusService.fetch<{
          data?: PendingConsolidation[];
        }>(API_GET_PENDING_CONSOLIDATIONS_URL(stateId));

        if (!Array.isArray(result?.data)) {
          throw new Error(`Consensus state ${stateId} returned malformed pending_consolidations response`);
        }

        return result.data;
      },
      stateId,
    );
  }
}
