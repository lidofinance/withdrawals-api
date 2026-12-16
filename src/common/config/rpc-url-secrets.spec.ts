import { extractRpcUrlSecrets } from './rpc-url-secrets';

describe('extractRpcUrlSecrets', () => {
  it.each(['lb.drpc.org', 'lb.drpc.live'])('masks the REST key rather than the network on %s', (host) => {
    expect(extractRpcUrlSecrets(`https://${host}/rest/secret-key/eth-beacon-chain-hoodi?provider_ids=drpc-core`)).toEqual([
      'secret-key',
    ]);
  });

  it('masks a trailing API key without including routing parameters', () => {
    expect(extractRpcUrlSecrets('https://eth-mainnet.g.alchemy.com/v2/secret-key?provider_ids=drpc-core')).toEqual([
      'secret-key',
    ]);
  });

  it('masks query credentials but not provider routing parameters', () => {
    expect(extractRpcUrlSecrets('https://lb.drpc.org/?network=hoodi&dkey=secret-key&provider_ids=drpc-core')).toEqual([
      'secret-key',
    ]);
  });

  it('masks URL credentials and both encoded and decoded path keys', () => {
    expect(extractRpcUrlSecrets('https://username:password@rpc.example/v2/secret%2Fkey')).toEqual(
      expect.arrayContaining(['username', 'password', 'secret%2Fkey', 'secret/key']),
    );
  });
});
