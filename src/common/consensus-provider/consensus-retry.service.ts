import { Inject, Injectable, HttpException } from '@nestjs/common';
import { LOGGER_PROVIDER, LoggerService } from '@lido-nestjs/logger';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ConfigService } from 'common/config/config.service';
import { PrometheusService } from 'common/prometheus/prometheus.service';
import { consensusErrorDetails, consensusOperation, elapsedMs } from './consensus-diagnostics';

@Injectable()
export class ConsensusRetryService {
  constructor(
    protected readonly configService: ConfigService,
    @Inject(LOGGER_PROVIDER) protected readonly logger: LoggerService,
    protected readonly prometheusService: PrometheusService,
  ) {}

  public async execute<T>(operation: string, fn: () => Promise<T>, stateId?: string): Promise<T> {
    const maxAttempts = this.configService.get('CL_STREAM_RETRY_ATTEMPTS');
    const retryDelayMs = this.configService.get('CL_STREAM_RETRY_DELAY_MS');
    const operationId = randomUUID();
    const startedAt = performance.now();
    const context = { service: 'consensus_retry_service', operation, operationId, stateId, maxAttempts };
    this.logger.log('Consensus stream operation started', { ...context, retryDelayMs });

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const attemptStartedAt = performance.now();
      const attemptContext = { ...context, attempt, streamAttempt: attempt };
      this.logger.log('Consensus stream attempt started', attemptContext);
      try {
        const result = await consensusOperation.run({ operation, operationId, streamAttempt: attempt, stateId }, fn);
        this.logger.log('Consensus stream operation completed', {
          ...attemptContext,
          attemptDurationMs: elapsedMs(attemptStartedAt),
          durationMs: elapsedMs(startedAt),
        });
        return result;
      } catch (error) {
        const status = error instanceof HttpException ? error.getStatus() : undefined;
        const details = {
          ...attemptContext,
          attemptDurationMs: elapsedMs(attemptStartedAt),
          durationMs: elapsedMs(startedAt),
          error: consensusErrorDetails(error, status),
        };
        if (attempt >= maxAttempts) {
          this.prometheusService.clApiRetryExhaustedTotal.labels({ operation }).inc();
          this.logger.error('Consensus stream operation exhausted retries', details);
          throw error;
        }

        this.prometheusService.clApiRetriesTotal.labels({ operation }).inc();
        this.logger.warn('Consensus stream operation failed, retrying', {
          ...details,
          nextAttempt: attempt + 1,
          retryDelayMs,
        });

        await this.delay(retryDelayMs);
      }
    }

    throw new Error(`Consensus retry loop unexpectedly completed for ${operation}`);
  }

  protected async delay(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}
