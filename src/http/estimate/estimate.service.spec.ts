import { BigNumber } from '@ethersproject/bignumber';
import { CHAINS } from '@lido-nestjs/constants';
import { EstimateService } from './estimate.service';

jest.mock('common/config', () => ({ ConfigService: class {} }));

describe('EstimateService', () => {
  const createService = (chainId: number) => {
    const logger = { error: jest.fn() };
    const estimateGas = {
      requestWithdrawalsWithPermit: jest.fn(),
      requestWithdrawalsWstETHWithPermit: jest.fn(),
    };
    const service = new EstimateService(
      logger as any,
      { get: jest.fn().mockReturnValue(chainId) } as any,
      { estimateGas } as any,
    );
    return { service, estimateGas, logger };
  };

  it.each([
    ['steth', 1, 1200000],
    ['steth', 3, 2300000],
    ['steth', 256, 141450000],
    ['wsteth', 1, 1250000],
    ['wsteth', 3, 2410000],
    ['wsteth', 256, 149150000],
  ])('returns the Hoodi fallback for %s with %i requests', async (token, requestCount, gasLimit) => {
    const { service, estimateGas } = createService(CHAINS.Hoodi);

    await expect(service.getEstimate({ token, requestCount })).resolves.toEqual({ gasLimit });
    expect(estimateGas.requestWithdrawalsWithPermit).not.toHaveBeenCalled();
    expect(estimateGas.requestWithdrawalsWstETHWithPermit).not.toHaveBeenCalled();
  });

  // eth_estimateGas on Sepolia block 12309514 (Amsterdam gas schedule), see estimate.constants.ts
  it.each([
    ['steth', 1, 1037466],
    ['steth', 2, 1515192],
    ['steth', 5, 2948381],
    ['steth', 10, 5337061],
    ['steth', 20, 10114473],
    ['wsteth', 1, 1081999],
    ['wsteth', 2, 1585752],
    ['wsteth', 5, 3097015],
    ['wsteth', 10, 5615786],
    ['wsteth', 20, 10653424],
  ])(
    'keeps 10%%+ headroom over measured Amsterdam gas for %s with %i requests',
    async (token, requestCount, measured) => {
      const { service } = createService(CHAINS.Hoodi);

      const { gasLimit } = await service.getEstimate({ token, requestCount });
      expect(gasLimit).toBeGreaterThanOrEqual(Math.ceil(measured * 1.1));
    },
  );

  it.each([
    ['steth', 'requestWithdrawalsWithPermit', 1750000],
    ['wsteth', 'requestWithdrawalsWstETHWithPermit', 1830000],
  ] as const)('uses the updated %s fallback on RPC failure', async (token, method, fallback) => {
    const { service, estimateGas, logger } = createService(CHAINS.Mainnet);
    estimateGas[method].mockRejectedValue(new Error('RPC unavailable'));

    await expect(service.getEstimate({ token, requestCount: 2 })).resolves.toEqual({ gasLimit: fallback });
    expect(estimateGas[method]).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalled();
  });

  it.each([
    ['steth', 'requestWithdrawalsWithPermit'],
    ['wsteth', 'requestWithdrawalsWstETHWithPermit'],
  ] as const)('preserves a successful RPC estimate for %s', async (token, method) => {
    const { service, estimateGas } = createService(CHAINS.Mainnet);
    estimateGas[method].mockResolvedValue(BigNumber.from(481000));

    await expect(service.getEstimate({ token, requestCount: 1 })).resolves.toEqual({ gasLimit: 481000 });
  });
});
