import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';

function listen(server: http.Server, port: number, host?: string): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host }, () => resolve(server.address() as AddressInfo));
  });
}

/** Issue #2295 — see test/listen-on-loopback.cjs. */
describe('test servers listen on 127.0.0.1 only', () => {
  const servers: http.Server[] = [];
  const createServer = (body: string): http.Server => {
    const server = http.createServer((_req, res) => res.end(body));
    servers.push(server);
    return server;
  };

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  });

  it('when supertest starts the server for a request', async () => {
    const server = createServer('own app');
    const pending = request(server).get('/');
    expect(server.address()).toMatchObject({ address: '127.0.0.1' });
    expect((await pending.expect(200)).text).toBe('own app');
  });

  it('when a test starts the server without an address', async () => {
    expect((await listen(createServer('own app'), 0)).address).toBe('127.0.0.1');
  });

  it('and get an error, not a shared port, when another program has the port', async () => {
    const { port } = await listen(createServer('stranger'), 0, '127.0.0.1');
    await expect(listen(createServer('own app'), port)).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  it('but a server that names its address keeps it', async () => {
    expect((await listen(createServer('own app'), 0, '0.0.0.0')).address).toBe('0.0.0.0');
  });
});
