import { ValidatorsService } from './validators.service';
import { MAINNET_CHURN_SPEC_PARAMS } from '../../common/spec/churn-spec-params';

jest.mock('common/config', () => ({}));
jest.mock('jobs/validators/utils/validators-stream', () => ({
  processValidatorsStream: jest.fn(),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { processValidatorsStream } = require('jobs/validators/utils/validators-stream');

describe('ValidatorsService.updateValidators', () => {
  const logger = { log: jest.fn(), debug: jest.fn(), error: jest.fn(), warn: jest.fn() };

  const activeValidator = {
    index: '1',
    balance: '32000000000',
    status: 'active_ongoing',
    validator: {
      pubkey: '0xaa',
      effective_balance: '32000000000',
      exit_epoch: '18446744073709551615',
      withdrawable_epoch: '18446744073709551615',
      withdrawal_credentials: '0x01' + '00'.repeat(31),
    },
  };

  const createMocks = () => ({
    prometheus: {},
    consensusProvider: { getStateValidatorsStream: jest.fn().mockResolvedValue('stream') },
    consensusClient: {
      getStateSweepData: jest.fn().mockResolvedValue({
        slot: '85206',
        next_withdrawal_validator_index: '148',
        builder_pending_withdrawals_count: 2,
        exited_builder_withdrawals_count: 1,
      }),
      getPendingConsolidations: jest.fn().mockResolvedValue([]),
    },
    config: { get: jest.fn() },
    consensusRetry: { execute: jest.fn(async (_operation, callback) => callback()) },
    // mirrors JobService.wrapJob: errors are caught, never re-thrown
    jobService: {
      wrapJob: jest.fn(async (_meta, cb) => {
        try {
          await cb();
        } catch (error) {
          logger.error(error);
        }
      }),
    },
    storage: {
      setActiveValidatorsCount: jest.fn(),
      setExitChurnLimit: jest.fn(),
      setConsolidationChurnLimit: jest.fn(),
      setTotalValidatorsCount: jest.fn(),
      setMaxExitEpoch: jest.fn(),
      setSweepMeanEpochs: jest.fn(),
      setLastUpdate: jest.fn(),
      setFrameBalances: jest.fn(),
      setWithdrawableLidoValidatorIds: jest.fn(),
      getTotalValidatorsCount: jest.fn().mockReturnValue(1),
      getActiveValidatorsCount: jest.fn().mockReturnValue(1),
      getFrameBalances: jest.fn().mockReturnValue({}),
    },
    cache: { saveDataToCache: jest.fn() },
    genesisTime: {
      getCurrentEpoch: jest.fn().mockReturnValue(252025),
      getFrameOfEpoch: jest.fn().mockReturnValue(1),
      getFrameByTimestamp: jest.fn().mockReturnValue(1),
      getSlotsPerEpoch: jest.fn().mockReturnValue(32),
      getSecondsPerSlot: jest.fn().mockReturnValue(12),
    },
    lidoKeys: {
      fetchLidoKeysData: jest.fn().mockResolvedValue({ data: [] }),
      getLidoValidatorsByKeys: jest.fn().mockResolvedValue([]),
    },
    sweep: { getSweepDelayInEpochs: jest.fn().mockResolvedValue(7) },
    spec: {
      isGlamsterdamReleasedAtEpoch: jest.fn().mockReturnValue(false),
      getChurnSpecParams: jest.fn().mockReturnValue(MAINNET_CHURN_SPEC_PARAMS),
    },
  });

  const createService = (mocks: ReturnType<typeof createMocks>) =>
    new ValidatorsService(
      logger as any,
      mocks.prometheus as any,
      mocks.consensusProvider as any,
      mocks.consensusClient as any,
      mocks.consensusRetry as any,
      mocks.config as any,
      mocks.jobService as any,
      mocks.storage as any,
      mocks.cache as any,
      mocks.genesisTime as any,
      mocks.lidoKeys as any,
      mocks.sweep as any,
      mocks.spec as any,
    );

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('threads builder payment and exited-builder counts into the sweep estimate', async () => {
    const mocks = createMocks();
    processValidatorsStream.mockResolvedValue([activeValidator]);
    const service = createService(mocks);

    await (service as any).updateValidators();

    expect(mocks.sweep.getSweepDelayInEpochs).toHaveBeenCalledWith([activeValidator], 252025, {
      pending: 2,
      exited: 1,
    });
    expect(mocks.consensusClient.getStateSweepData).toHaveBeenCalledWith('head', 252025);
    expect(mocks.storage.setSweepMeanEpochs).toHaveBeenCalledWith(7);
    expect(mocks.storage.setExitChurnLimit).toHaveBeenCalledWith(4);
    expect(mocks.storage.setConsolidationChurnLimit).toHaveBeenCalledWith(0);
    expect(mocks.storage.setLastUpdate).toHaveBeenCalled();
    expect(mocks.cache.saveDataToCache).toHaveBeenCalled();
  });

  it('leaves every storage untouched when the beacon-state fetch fails', async () => {
    const mocks = createMocks();
    processValidatorsStream.mockResolvedValue([activeValidator]);
    mocks.consensusClient.getStateSweepData.mockRejectedValue(new Error('CL unavailable'));
    const service = createService(mocks);

    await (service as any).updateValidators();

    expect(mocks.storage.setSweepMeanEpochs).not.toHaveBeenCalled();
    expect(mocks.storage.setExitChurnLimit).not.toHaveBeenCalled();
    expect(mocks.storage.setConsolidationChurnLimit).not.toHaveBeenCalled();
    expect(mocks.storage.setMaxExitEpoch).not.toHaveBeenCalled();
    expect(mocks.storage.setLastUpdate).not.toHaveBeenCalled();
    expect(mocks.cache.saveDataToCache).not.toHaveBeenCalled();
  });

  describe('pending consolidations', () => {
    const FRAME = 1;
    const exitingValidator = (index: string, balanceGwei: string) => ({
      index,
      balance: balanceGwei,
      status: 'active_exiting',
      validator: { ...activeValidator.validator, exit_epoch: '252100', withdrawable_epoch: '252356' },
    });

    it('excludes Lido validators that are pending consolidation sources from frame balances', async () => {
      const mocks = createMocks();
      const realExit = exitingValidator('10', '32000000000');
      // consolidation source: balance moves to the target validator, not the withdrawal vault
      const consolidationSource = exitingValidator('11', '2048000000000');
      processValidatorsStream.mockResolvedValue([activeValidator, realExit, consolidationSource]);
      mocks.lidoKeys.getLidoValidatorsByKeys.mockResolvedValue([activeValidator, realExit, consolidationSource]);
      mocks.consensusClient.getPendingConsolidations.mockResolvedValue([{ source_index: '11', target_index: '999' }]);
      const service = createService(mocks);

      await (service as any).updateValidators();

      // queried at the same slot as the beacon state used for the sweep estimate
      expect(mocks.consensusClient.getPendingConsolidations).toHaveBeenCalledWith('85206');
      const frameBalances = mocks.storage.setFrameBalances.mock.calls[0][0];
      expect(Object.keys(frameBalances)).toEqual([String(FRAME + 1)]);
      expect(frameBalances[FRAME + 1].toString()).toBe('32000000000000000000');
      expect(mocks.storage.setWithdrawableLidoValidatorIds).toHaveBeenCalledWith(['10']);
      expect(mocks.storage.setLastUpdate).toHaveBeenCalled();
    });

    it('keeps all exiting validators when there are no pending consolidations', async () => {
      const mocks = createMocks();
      const validators = [exitingValidator('10', '32000000000'), exitingValidator('11', '32000000000')];
      processValidatorsStream.mockResolvedValue(validators);
      mocks.lidoKeys.getLidoValidatorsByKeys.mockResolvedValue(validators);
      const service = createService(mocks);

      await (service as any).updateValidators();

      const frameBalances = mocks.storage.setFrameBalances.mock.calls[0][0];
      expect(frameBalances[FRAME + 1].toString()).toBe('64000000000000000000');
      expect(mocks.storage.setWithdrawableLidoValidatorIds).toHaveBeenCalledWith(['10', '11']);
    });

    it('keeps previous frame balances when pending consolidations cannot be fetched', async () => {
      const mocks = createMocks();
      const validators = [exitingValidator('10', '32000000000')];
      processValidatorsStream.mockResolvedValue(validators);
      mocks.lidoKeys.getLidoValidatorsByKeys.mockResolvedValue(validators);
      mocks.consensusClient.getPendingConsolidations.mockRejectedValue(new Error('CL unavailable'));
      const service = createService(mocks);

      await (service as any).updateValidators();

      expect(mocks.storage.setFrameBalances).not.toHaveBeenCalled();
      expect(mocks.storage.setWithdrawableLidoValidatorIds).not.toHaveBeenCalled();
      expect(mocks.storage.setLastUpdate).not.toHaveBeenCalled();
      expect(mocks.cache.saveDataToCache).not.toHaveBeenCalled();
    });
  });
});

type JobMethod = 'updateValidators' | 'updateLidoWithdrawableValidators';

describe('ValidatorsService jobs', () => {
  it.each<[JobMethod, JobMethod]>([
    ['updateValidators', 'updateLidoWithdrawableValidators'],
    ['updateLidoWithdrawableValidators', 'updateValidators'],
  ])('does not overlap %s and %s', async (firstMethod, secondMethod) => {
    let releaseFirst: () => void;
    let notifyFirstStarted: () => void;
    const firstFinished = new Promise<void>((resolve) => (releaseFirst = resolve));
    const firstStarted = new Promise<void>((resolve) => (notifyFirstStarted = resolve));
    const startedJobs: string[] = [];
    const jobService = {
      wrapJob: jest.fn(async ({ name }: { name: string }) => {
        startedJobs.push(name);
        if (startedJobs.length === 1) {
          notifyFirstStarted();
          await firstFinished;
        }
      }),
    };
    const service = new ValidatorsService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      jobService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    ) as unknown as Record<JobMethod, () => Promise<void>>;

    const first = service[firstMethod]();
    await firstStarted;
    const second = service[secondMethod]();

    expect(startedJobs).toHaveLength(1);

    releaseFirst();
    await Promise.all([first, second]);
    expect(startedJobs).toHaveLength(2);
  });
});
