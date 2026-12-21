jest.mock('common/config', () => ({ ConfigService: class {} }));

import { ValidatorsService } from './validators.service';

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

describe('ValidatorsService.findAndSetLidoValidatorsWithdrawableBalances', () => {
  const FAR_FUTURE = '18446744073709551615';
  const FRAME = 100;

  const makeValidator = (index: string, withdrawableEpoch: string, balanceGwei: string) => ({
    index,
    balance: balanceGwei,
    status: 'active_exiting',
    validator: { withdrawable_epoch: withdrawableEpoch },
  });

  const setup = (lidoValidators: unknown[], pendingConsolidations: unknown) => {
    const validatorsStorageService = {
      getTotalValidatorsCount: jest.fn(() => 1000),
      getActiveValidatorsCount: jest.fn(() => 1000),
      setFrameBalances: jest.fn(),
      setWithdrawableLidoValidatorIds: jest.fn(),
    };
    const consensusClientService = {
      getStateSweepData: jest.fn(async () => ({ slot: '0', next_withdrawal_validator_index: '0' })),
      getPendingConsolidations: jest.fn(async () => pendingConsolidations),
    };
    const service = new ValidatorsService(
      { log: jest.fn(), debug: jest.fn(), warn: jest.fn() } as never,
      {} as never,
      {} as never,
      consensusClientService as never,
      {} as never,
      {} as never,
      {} as never,
      validatorsStorageService as never,
      {} as never,
      { getCurrentEpoch: jest.fn(() => 10), getFrameByTimestamp: jest.fn(() => FRAME - 1) } as never,
      {
        fetchLidoKeysData: jest.fn(async () => ({ data: [] })),
        getLidoValidatorsByKeys: jest.fn(async () => lidoValidators),
      } as never,
      {} as never,
    ) as unknown as { findAndSetLidoValidatorsWithdrawableBalances: (v: unknown[]) => Promise<void> };

    return { service, validatorsStorageService, consensusClientService };
  };

  it('excludes Lido validators that are pending consolidation sources', async () => {
    const { service, validatorsStorageService, consensusClientService } = setup(
      [
        makeValidator('1', '20', '32000000000'), // real exit
        makeValidator('2', '20', '2048000000000'), // consolidation source: balance goes to target, not vault
        makeValidator('3', FAR_FUTURE, '32000000000'), // active, not exiting
      ],
      [{ source_index: '2', target_index: '999' }],
    );

    await service.findAndSetLidoValidatorsWithdrawableBalances([]);

    expect(consensusClientService.getPendingConsolidations).toHaveBeenCalledWith('head');
    const frameBalances = validatorsStorageService.setFrameBalances.mock.calls[0][0];
    expect(Object.keys(frameBalances)).toEqual([String(FRAME)]);
    expect(frameBalances[FRAME].toString()).toBe('32000000000000000000');
    expect(validatorsStorageService.setWithdrawableLidoValidatorIds).toHaveBeenCalledWith(['1']);
  });

  it('keeps all exiting validators when there are no pending consolidations', async () => {
    const { service, validatorsStorageService } = setup(
      [makeValidator('1', '20', '32000000000'), makeValidator('2', '20', '32000000000')],
      [],
    );

    await service.findAndSetLidoValidatorsWithdrawableBalances([]);

    const frameBalances = validatorsStorageService.setFrameBalances.mock.calls[0][0];
    expect(frameBalances[FRAME].toString()).toBe('64000000000000000000');
    expect(validatorsStorageService.setWithdrawableLidoValidatorIds).toHaveBeenCalledWith(['1', '2']);
  });

  it('does not overwrite stored balances when pending consolidations cannot be fetched', async () => {
    const { service, validatorsStorageService, consensusClientService } = setup(
      [makeValidator('1', '20', '32000000000')],
      [],
    );
    consensusClientService.getPendingConsolidations.mockRejectedValueOnce(new Error('CL unavailable'));

    await expect(service.findAndSetLidoValidatorsWithdrawableBalances([])).rejects.toThrow('CL unavailable');
    expect(validatorsStorageService.setFrameBalances).not.toHaveBeenCalled();
    expect(validatorsStorageService.setWithdrawableLidoValidatorIds).not.toHaveBeenCalled();
  });
});
