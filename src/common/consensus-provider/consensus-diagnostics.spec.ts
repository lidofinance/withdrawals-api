import { createServer, get, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  consensusEndpoint,
  consensusErrorDetails,
  consensusHttpObserver,
  consensusResponseHeaders,
  providerHost,
} from './consensus-diagnostics';

describe('consensus diagnostics', () => {
  it('only records allowlisted headers and excludes the authenticated URL and query', () => {
    const url = 'https://user:password@lb.drpc.org/apikey/eth/v2/debug/beacon/states/head?dkey=secret';
    expect(consensusEndpoint(url)).toBe('/eth/v2/debug/beacon/states/head');
    expect(providerHost(url)).toBe('lb.drpc.org');
    const headers = {
      'x-drpc-trace-id': 'drpc-id',
      'x-alchemy-trace-id': 'alchemy-id',
      'x-drpc-owner-id': 'private-owner',
      'x-drpc-key': 'secret',
      'set-cookie': 'secret',
      authorization: 'secret',
      location: url,
    };
    expect(consensusResponseHeaders((name) => headers[name])).toEqual({
      'x-drpc-trace-id': 'drpc-id',
      'x-alchemy-trace-id': 'alchemy-id',
    });
    const details = consensusErrorDetails(Object.assign(new Error(url), { code: 'ECONNRESET' }));
    expect(details).toMatchObject({ name: 'Error', code: 'ECONNRESET' });
    expect(JSON.stringify(details)).not.toContain('secret');
  });

  it('captures native HTTP headers for scoped failed requests but not unrelated concurrent requests', async () => {
    const server: Server = createServer((request, response) => {
      response.writeHead(503, {
        'x-drpc-trace-id': request.url.slice(1),
        'set-cookie': 'private-cookie',
      });
      response.end('unavailable');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const request = (path: string) =>
        new Promise<void>((resolve, reject) => {
          get(`http://127.0.0.1:${port}/${path}`, (response) => {
            response.resume();
            response.once('end', resolve);
            response.once('error', reject);
          }).once('error', reject);
        });
      const first = jest.fn();
      const second = jest.fn();
      const observe = (requestGroupId: string, callback: jest.Mock) =>
        consensusHttpObserver.run(
          {
            requestGroupId,
            onResponse: (response) =>
              callback(response.statusCode, consensusResponseHeaders((name) => response.headers[name])),
            onError: jest.fn(),
          },
          () => request(requestGroupId),
        );
      await Promise.all([observe('one', first), request('not-cl'), observe('two', second)]);
      expect(first).toHaveBeenCalledTimes(1);
      expect(first).toHaveBeenCalledWith(503, expect.objectContaining({ 'x-drpc-trace-id': 'one' }));
      expect(second).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledWith(503, expect.objectContaining({ 'x-drpc-trace-id': 'two' }));
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  });
});
