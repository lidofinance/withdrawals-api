import { CronJob } from 'cron';
import { Inject } from '@nestjs/common';
import { LOGGER_PROVIDER, LoggerService } from 'common/logger';
import { JobService } from 'common/job';
import { ConfigService } from 'common/config';
import { FAR_FUTURE_EPOCH } from 'common/constants';
import { ConsensusProviderService } from 'common/consensus-provider';
import { ConsensusClientService } from 'common/consensus-provider/consensus-client.service';
import { ConsensusRetryService } from 'common/consensus-provider/consensus-retry.service';
import { GenesisTimeService } from 'common/genesis-time';
import { OneAtTime } from '@lido-nestjs/decorators';
import { ValidatorsStorageService } from 'storage';
import {
  FALLBACK_VALIDATOR_UPDATE_CRONS_BY_CHAIN_ID,
  LIDO_WITHDRAWABLE_VALIDATORS_CRON,
  MAX_SEED_LOOKAHEAD,
} from './validators.constants';
import { BigNumber } from '@ethersproject/bignumber';
import { processValidatorsStream } from 'jobs/validators/utils/validators-stream';
import { unblock } from 'common/utils/unblock';
import { LidoKeysService } from './lido-keys';
import { parseGwei } from 'common/utils/parse-gwei';
import { ValidatorsCacheService } from 'storage/validators/validators-cache.service';
import { CronExpression } from '@nestjs/schedule';
import { PrometheusService } from 'common/prometheus';
import { stringifyFrameBalances } from 'common/validators/strigify-frame-balances';
import { getValidatorWithdrawalTimestamp } from './utils/get-validator-withdrawal-timestamp';
import { countUnavailablePayloadSlots } from '../../common/consensus-provider/utils/count-unavailable-payload-slots';
import {
  BeaconStateSweepData,
  IndexedValidator,
  ResponseValidatorsData,
} from '../../common/consensus-provider/consensus-provider.types';
import { SweepService, WithdrawalSweepState } from '../../common/sweep';
import { toEth } from '../../common/utils/to-eth';
import { getConsolidationChurnLimit, getExitChurnLimit } from './utils/get-churn-limit';
import { SpecService } from '../../common/spec';

export class ValidatorsService {
  static SERVICE_LOG_NAME = 'validators';
  private cronJobs: CronJob[] = [];
  private validatorUpdateCronTimes: string[] = [];
  // Both jobs use the same validator state and must not run together.
  private validatorsJobQueue: Promise<void> = Promise.resolve();
  protected static readonly UPDATE_DELAY_MS = 30 * 60 * 1000;

  constructor(
    @Inject(LOGGER_PROVIDER) protected readonly logger: LoggerService,

    protected readonly prometheusService: PrometheusService,
    protected readonly consensusProviderService: ConsensusProviderService,
    protected readonly consensusClientService: ConsensusClientService,
    protected readonly consensusRetryService: ConsensusRetryService,
    protected readonly configService: ConfigService,
    protected readonly jobService: JobService,
    protected readonly validatorsStorageService: ValidatorsStorageService,
    protected readonly validatorsCacheService: ValidatorsCacheService,
    protected readonly genesisTimeService: GenesisTimeService,
    protected readonly lidoKeys: LidoKeysService,
    protected readonly sweepService: SweepService,
    protected readonly specService: SpecService,
  ) {}

  /**
   * Initializes the job
   */
  public async initialize(): Promise<void> {
    if (this.configService.get('IS_SERVICE_UNAVAILABLE')) {
      return;
    }

    await this.validatorsCacheService.initializeFromCache();

    const envCronTime = this.configService.get('JOB_INTERVAL_VALIDATORS');
    const chainId = this.configService.get('CHAIN_ID');
    const fallbackCronTimes = FALLBACK_VALIDATOR_UPDATE_CRONS_BY_CHAIN_ID[chainId] ?? CronExpression.EVERY_3_HOURS;
    const cronTimes = envCronTime
      ? [envCronTime]
      : Array.isArray(fallbackCronTimes)
      ? fallbackCronTimes
      : [fallbackCronTimes];
    this.validatorUpdateCronTimes = cronTimes;

    try {
      await this.updateValidators();
    } catch (error) {
      this.logger.error(error);
    }

    this.cronJobs = cronTimes.map((cronTime) => {
      const cronJob = new CronJob(cronTime, () => this.updateValidators());
      cronJob.start();

      return cronJob;
    });

    try {
      await this.updateLidoWithdrawableValidators();
    } catch (error) {
      this.logger.error(error);
    }

    // Full validator updates can start on the half-hour. Run the dependent job
    // five seconds later so it queues after the full update at those times.
    const lidoWithdrawableJob = new CronJob(LIDO_WITHDRAWABLE_VALIDATORS_CRON, () =>
      this.updateLidoWithdrawableValidators(),
    );
    lidoWithdrawableJob.start();

    this.logger.log('Service initialized', { service: ValidatorsService.SERVICE_LOG_NAME, cronTime: cronTimes });
  }

  public rescheduleCronJobs(newInitialEpoch: number, newEpochsPerFrame: number) {
    const cronTimes = this.buildCron(newInitialEpoch, newEpochsPerFrame);

    if (cronTimes.length === 0) {
      this.logger.log('Skip validators cron reschedule because  nothing to schedule', {
        service: ValidatorsService.SERVICE_LOG_NAME,
        cronTimes,
      });
      return;
    }

    if (
      this.validatorUpdateCronTimes.length === cronTimes.length &&
      this.validatorUpdateCronTimes.every((cronTime, index) => cronTime === cronTimes[index])
    ) {
      this.logger.log('Skip validators cron reschedule because cron times did not change', {
        service: ValidatorsService.SERVICE_LOG_NAME,
        cronTimes,
      });
      return;
    }

    this.cronJobs.forEach((cronJob) => {
      cronJob.stop();
    });

    this.validatorUpdateCronTimes = cronTimes;
    this.cronJobs = cronTimes.map((cronTime) => {
      const cronJob = new CronJob(cronTime, () => this.updateValidators());
      cronJob.start();

      return cronJob;
    });
  }

  @OneAtTime()
  protected async updateValidators(): Promise<void> {
    await this.enqueueValidatorsJob(() => this.runUpdateValidators());
  }

  private async runUpdateValidators(): Promise<void> {
    await this.jobService.wrapJob(
      { name: 'update validators', service: ValidatorsService.SERVICE_LOG_NAME },
      async () => {
        this.logger.log('Start update validators', { service: ValidatorsService.SERVICE_LOG_NAME });
        this.logMemoryUsage('validators update started');

        const indexedValidators = await this.consensusRetryService.execute<ResponseValidatorsData>(
          'get_state_validators',
          async () => {
            const stream = await this.consensusProviderService.getStateValidatorsStream({
              stateId: 'head',
            });
            return processValidatorsStream(stream);
          },
          'head',
        );
        this.logMemoryUsage('validators loaded from CL', { validatorsCount: indexedValidators.length });
        const currentEpoch = this.genesisTimeService.getCurrentEpoch();
        const isGlamsterdam = this.specService.isGlamsterdamReleasedAtEpoch(currentEpoch);
        const state = await this.consensusClientService.getStateSweepData('head', currentEpoch);

        const sweepMeanEpochs = await this.sweepService.getSweepDelayInEpochs(indexedValidators, currentEpoch, {
          pending: state.builder_pending_withdrawals_count,
          exited: state.exited_builder_withdrawals_count,
        });
        this.validatorsStorageService.setSweepMeanEpochs(sweepMeanEpochs);
        let activeValidatorCount = 0;
        let maxExitEpoch = `${currentEpoch + MAX_SEED_LOOKAHEAD + 1}`;
        let totalActiveBalance = BigNumber.from(0);

        for (const item of indexedValidators) {
          if (['active_ongoing', 'active_exiting', 'active_slashed'].includes(item.status)) {
            activeValidatorCount++;
            totalActiveBalance = totalActiveBalance.add(item.balance);
          }

          if (item.validator.exit_epoch !== FAR_FUTURE_EPOCH.toString()) {
            if (BigNumber.from(item.validator.exit_epoch).gt(BigNumber.from(maxExitEpoch))) {
              maxExitEpoch = item.validator.exit_epoch;
            }
          }

          await unblock();
        }

        this.logger.debug(
          'found validators',
          {
            indexedValidatorsCount: indexedValidators.length,
            activeValidatorsCount: activeValidatorCount,
            service: ValidatorsService.SERVICE_LOG_NAME,
          },
          {},
        );

        this.validatorsStorageService.setActiveValidatorsCount(activeValidatorCount);
        const churnSpecParams = this.specService.getChurnSpecParams();
        this.validatorsStorageService.setExitChurnLimit(
          getExitChurnLimit(totalActiveBalance, isGlamsterdam, churnSpecParams).toNumber(),
        );
        this.validatorsStorageService.setConsolidationChurnLimit(
          getConsolidationChurnLimit(totalActiveBalance, churnSpecParams).toNumber(),
        );
        this.validatorsStorageService.setTotalValidatorsCount(indexedValidators.length);
        this.validatorsStorageService.setMaxExitEpoch(maxExitEpoch);
        await this.findAndSetLidoValidatorsWithdrawableBalances(indexedValidators, state);
        this.validatorsStorageService.setLastUpdate(Math.floor(Date.now() / 1000));
        await this.validatorsCacheService.saveDataToCache();

        this.logAnalyticsAboutFrameBalances();
        this.logMemoryUsage('validators update completed', { validatorsCount: indexedValidators.length });

        const currentFrame = this.genesisTimeService.getFrameOfEpoch(this.genesisTimeService.getCurrentEpoch());
        const frameBalances = this.validatorsStorageService.getFrameBalances();
        this.logger.log('End update validators', {
          service: ValidatorsService.SERVICE_LOG_NAME,
          activeValidatorCount,
          maxExitEpoch,
          frameBalances: frameBalances ? stringifyFrameBalances(frameBalances) : null,
          currentFrame,
        });
      },
    );
  }

  protected async findAndSetLidoValidatorsWithdrawableBalances(
    validators: IndexedValidator[],
    state: BeaconStateSweepData,
  ) {
    const keysData = await this.lidoKeys.fetchLidoKeysData();
    this.logger.debug('fetchLidoKeysData', {
      keysDataLength: keysData.data.length,
      service: ValidatorsService.SERVICE_LOG_NAME,
    });
    const lidoValidators = await this.lidoKeys.getLidoValidatorsByKeys(keysData.data, validators);
    this.logMemoryUsage('Lido keys and validators loaded', {
      keysCount: keysData.data.length,
      lidoValidatorsCount: lidoValidators.length,
    });
    this.logger.debug('lidoValidators', {
      lidoValidatorsLength: lidoValidators.length,
      service: ValidatorsService.SERVICE_LOG_NAME,
    });

    const frameBalances = {};
    const currentEpoch = this.genesisTimeService.getCurrentEpoch();
    const totalValidatorsCount = this.validatorsStorageService.getTotalValidatorsCount();
    const activeValidatorCount = this.validatorsStorageService.getActiveValidatorsCount();
    const now = Date.now();
    const withdrawalSweepState = await this.getWithdrawalSweepState(state);
    // Consolidation sources get exit_epoch/withdrawable_epoch like exiting validators, but their
    // balance moves to the target validator instead of the withdrawal vault, so it never becomes
    // available for withdrawal-queue finalization.
    const consolidationSourceIndexes = await this.getPendingConsolidationSourceIndexes(state.slot);
    let skippedConsolidationsCount = 0;
    let skippedConsolidationsBalance = BigNumber.from(0);

    const withdrawableLidoValidatorIds: string[] = [];
    for (const item of lidoValidators) {
      const isWithdrawable =
        item.validator.withdrawable_epoch !== FAR_FUTURE_EPOCH.toString() && BigNumber.from(item.balance).gt(0);

      if (isWithdrawable && consolidationSourceIndexes.has(String(item.index))) {
        skippedConsolidationsCount++;
        skippedConsolidationsBalance = skippedConsolidationsBalance.add(parseGwei(item.balance));
      } else if (isWithdrawable) {
        const withdrawableEpoch = +item.validator.withdrawable_epoch.toString();
        const estimatedWithdrawalTimestamp = getValidatorWithdrawalTimestamp({
          validatorIndex: BigNumber.from(item.index),
          sweepCursorValidatorIndex: withdrawalSweepState.sweepCursorValidatorIndex,
          totalValidatorsCount,
          activeValidatorCount,
          currentEpoch,
          withdrawableEpoch,
          blockedByDeferredSlots: withdrawalSweepState.blockedByDeferredSlots,
          nowMs: now,
          slotsPerEpoch: this.genesisTimeService.getSlotsPerEpoch(),
          secondsPerSlot: this.genesisTimeService.getSecondsPerSlot(),
        });
        const frame = this.genesisTimeService.getFrameByTimestamp(estimatedWithdrawalTimestamp) + 1;
        const prevBalance = frameBalances[frame];
        const balance = parseGwei(item.balance);
        frameBalances[frame] = prevBalance ? prevBalance.add(balance) : BigNumber.from(balance);
        withdrawableLidoValidatorIds.push(item.index);
      }

      await unblock();
    }

    this.logger.log('Skipped Lido validators pending consolidation', {
      service: ValidatorsService.SERVICE_LOG_NAME,
      pendingConsolidationsCount: consolidationSourceIndexes.size,
      skippedLidoValidatorsCount: skippedConsolidationsCount,
      skippedLidoBalanceEth: toEth(skippedConsolidationsBalance).toString(),
    });

    this.validatorsStorageService.setFrameBalances(frameBalances);
    this.validatorsStorageService.setWithdrawableLidoValidatorIds(withdrawableLidoValidatorIds);
  }

  protected async getPendingConsolidationSourceIndexes(stateId: string): Promise<Set<string>> {
    const pendingConsolidations = await this.consensusClientService.getPendingConsolidations(stateId);
    return new Set(pendingConsolidations.map(({ source_index }) => String(source_index)));
  }

  private enqueueValidatorsJob(job: () => Promise<void>): Promise<void> {
    const nextJob = this.validatorsJobQueue.then(job);
    this.validatorsJobQueue = nextJob.catch(() => undefined);
    return nextJob;
  }

  private logMemoryUsage(stage: string, counts: Record<string, number> = {}): void {
    const { rss, heapUsed, heapTotal, external, arrayBuffers } = process.memoryUsage();
    const toMiB = (bytes: number) => Math.round(bytes / 1024 / 1024);

    this.logger.log('Validators memory usage', {
      service: ValidatorsService.SERVICE_LOG_NAME,
      stage,
      ...counts,
      rssMiB: toMiB(rss),
      heapUsedMiB: toMiB(heapUsed),
      heapTotalMiB: toMiB(heapTotal),
      externalMiB: toMiB(external),
      arrayBuffersMiB: toMiB(arrayBuffers),
      maxRssMiB: Math.round(process.resourceUsage().maxRSS / 1024),
    });
  }

  // updates withdrawable lido validators based on previously identified IDs
  @OneAtTime()
  protected async updateLidoWithdrawableValidators() {
    await this.enqueueValidatorsJob(() => this.runUpdateLidoWithdrawableValidators());
  }

  private async runUpdateLidoWithdrawableValidators(): Promise<void> {
    await this.jobService.wrapJob(
      { name: 'update lido withdrawable validators', service: ValidatorsService.SERVICE_LOG_NAME },
      async () => {
        this.logger.log('Start update lido withdrawable validators', { service: ValidatorsService.SERVICE_LOG_NAME });
        this.logMemoryUsage('lido withdrawable validators update started');

        const validatorIds = this.validatorsStorageService.getWithdrawableLidoValidatorIds();
        const totalValidatorsCount = this.validatorsStorageService.getTotalValidatorsCount();
        const activeValidatorCount = this.validatorsStorageService.getActiveValidatorsCount();
        const currentEpoch = this.genesisTimeService.getCurrentEpoch();
        const now = Date.now();
        const frameBalances = {};
        const state = await this.consensusClientService.getStateSweepData('head', currentEpoch);

        const withdrawalSweepState = await this.getWithdrawalSweepState(state);

        const batchSize = 20;
        for (let i = 0; i < validatorIds.length; i += batchSize) {
          const batch = validatorIds.slice(i, i + batchSize);

          const stateValidators = await this.consensusProviderService.getStateValidators({
            stateId: 'head',
            id: batch,
          });

          for (let j = 0; j < batch.length; j++) {
            const stateValidator = stateValidators.data[j];

            const withdrawableEpoch = +stateValidator.validator.withdrawable_epoch.toString();
            const estimatedWithdrawalTimestamp = getValidatorWithdrawalTimestamp({
              validatorIndex: BigNumber.from(stateValidator.index),
              totalValidatorsCount,
              activeValidatorCount,
              sweepCursorValidatorIndex: withdrawalSweepState.sweepCursorValidatorIndex,
              currentEpoch,
              withdrawableEpoch,
              blockedByDeferredSlots: withdrawalSweepState.blockedByDeferredSlots,
              nowMs: now,
              slotsPerEpoch: this.genesisTimeService.getSlotsPerEpoch(),
              secondsPerSlot: this.genesisTimeService.getSecondsPerSlot(),
            });

            const frame = this.genesisTimeService.getFrameByTimestamp(estimatedWithdrawalTimestamp) + 1;
            const prevBalance = frameBalances[frame];
            const balance = parseGwei(stateValidator.balance);
            frameBalances[frame] = prevBalance ? prevBalance.add(balance) : BigNumber.from(balance);
          }
        }

        this.validatorsStorageService.setFrameBalances(frameBalances);
        this.validatorsStorageService.setWithdrawableLidoValidatorsLastUpdate(Math.floor(Date.now() / 1000));
        this.logMemoryUsage('lido withdrawable validators update completed', {
          withdrawableLidoValidatorsCount: validatorIds.length,
        });
        this.logger.log('End update lido withdrawable validators', {
          service: ValidatorsService.SERVICE_LOG_NAME,
          frameBalances: stringifyFrameBalances(frameBalances),
        });
        this.logAnalyticsAboutFrameBalances();
      },
    );
  }

  protected async getWithdrawalSweepState(state: BeaconStateSweepData): Promise<WithdrawalSweepState> {
    const nextWithdrawalValidatorIndex = state.next_withdrawal_validator_index;

    if (nextWithdrawalValidatorIndex === undefined) {
      throw new Error(`Consensus state is missing next_withdrawal_validator_index`);
    }

    const blockedByDeferredSlots = countUnavailablePayloadSlots(
      Number(state.slot),
      state.execution_payload_availability,
    );
    const hasDeferredWithdrawals = blockedByDeferredSlots > 0;

    const sweepState: WithdrawalSweepState = {
      sweepCursorValidatorIndex: BigNumber.from(nextWithdrawalValidatorIndex),
      hasDeferredWithdrawals,
      blockedByDeferredSlots,
      stateSlot: state.slot,
      source: 'consensus',
    };

    this.logger.log('Using withdrawal sweep state from consensus', {
      service: ValidatorsService.SERVICE_LOG_NAME,
      sweepCursorValidatorIndex: sweepState.sweepCursorValidatorIndex.toString(),
      hasDeferredWithdrawals: sweepState.hasDeferredWithdrawals,
      blockedByDeferredSlots: sweepState.blockedByDeferredSlots,
      stateSlot: sweepState.stateSlot,
    });

    return sweepState;
  }

  protected logAnalyticsAboutFrameBalances() {
    const currentFrame = this.genesisTimeService.getFrameOfEpoch(this.genesisTimeService.getCurrentEpoch());
    const frameBalances = this.validatorsStorageService.getFrameBalances();

    const someFrame = Object.keys(frameBalances).some((frame) => {
      return +frame < currentFrame;
    });

    if (someFrame) {
      this.logger.warn('frameBalances contains frames in past', {
        frameBalances: stringifyFrameBalances(frameBalances),
        currentFrame,
      });
    }

    const sum = Object.keys(frameBalances).reduce((acc, item) => {
      return acc.add(frameBalances[item]);
    }, BigNumber.from(0));

    this.prometheusService.sumValidatorsBalances.set(toEth(sum).toNumber());
  }

  // example: newInitialEpoch=91799, newEpochsPerFrame=45
  // 45 * 32 * 12 / 3600 = 4.8 hours each frame (5 times per day)
  public buildCron(newInitialEpoch: number, newEpochsPerFrame: number) {
    const firstDate = this.genesisTimeService.getTimestampByEpoch(newInitialEpoch);
    const eachSec =
      newEpochsPerFrame * this.genesisTimeService.getSlotsPerEpoch() * this.genesisTimeService.getSecondsPerSlot();
    const secondsPerDay = 24 * 60 * 60;

    if (secondsPerDay % eachSec !== 0) {
      this.logger.warn('VEBO frame duration does not fit a simple daily cron schedule', {
        service: ValidatorsService.SERVICE_LOG_NAME,
        newInitialEpoch,
        newEpochsPerFrame,
        eachSec,
      });
      return [];
    }

    const firstRunAt = new Date(firstDate + ValidatorsService.UPDATE_DELAY_MS);
    const firstRunAtSecondOfDay =
      firstRunAt.getUTCHours() * 3600 + firstRunAt.getUTCMinutes() * 60 + firstRunAt.getUTCSeconds();
    const runsPerDay = secondsPerDay / eachSec;

    const cronEntries = Array.from({ length: runsPerDay }, (_, index) => {
      const runAtSecondOfDay = (firstRunAtSecondOfDay + index * eachSec) % secondsPerDay;
      const hours = Math.floor(runAtSecondOfDay / 3600);
      const minutes = Math.floor((runAtSecondOfDay % 3600) / 60);

      return {
        sortKey: runAtSecondOfDay,
        cron: `${minutes} ${hours} * * *`,
      };
    });

    return cronEntries.sort((left, right) => left.sortKey - right.sortKey).map((entry) => entry.cron);
  }
}
