import { FastifyAdapter } from '@nestjs/platform-fastify';

import { TRUST_PROXY } from './trust-proxy';

describe('TRUST_PROXY', () => {
  const adapter = new FastifyAdapter({ trustProxy: TRUST_PROXY });
  const fastify = adapter.getInstance();

  beforeAll(async () => {
    fastify.get('/ip', async (request) => ({ ip: request.ip }));
    await fastify.ready();
  });

  afterAll(async () => {
    await fastify.close();
  });

  const resolveIp = async (remoteAddress: string, xff?: string) => {
    const response = await fastify.inject({
      method: 'GET',
      url: '/ip',
      remoteAddress,
      headers: xff ? { 'x-forwarded-for': xff } : {},
    });
    return response.json().ip;
  };

  it('ignores X-Forwarded-For sent directly from a public address', async () => {
    expect(await resolveIp('203.0.113.7', '1.2.3.4')).toBe('203.0.113.7');
  });

  it.each(['127.0.0.1', '172.17.0.1', '10.42.0.15', '192.168.1.10'])(
    'takes the client from X-Forwarded-For when the peer is the proxy (%s)',
    async (proxy) => {
      expect(await resolveIp(proxy, '198.51.100.20')).toBe('198.51.100.20');
    },
  );

  it('stops at the first public hop, so a forged left-most entry is ignored', async () => {
    // forged, real client, Cloudflare edge — as appended by Cloudflare + nginx
    expect(await resolveIp('172.17.0.1', '1.2.3.4, 198.51.100.20, 104.16.0.1')).toBe('104.16.0.1');
  });

  it('falls back to the socket address when no header is present', async () => {
    expect(await resolveIp('172.17.0.1')).toBe('172.17.0.1');
  });
});
