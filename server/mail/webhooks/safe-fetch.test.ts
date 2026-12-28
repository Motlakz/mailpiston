import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { publicOnlyLookup, safeFetch } from './safe-fetch';

let server: Server | undefined;

afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

async function listen(
  handler: Parameters<typeof createServer>[1],
): Promise<number> {
  server = createServer(handler!);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

const init = (signal = AbortSignal.timeout(2_000)) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: '{"é":1}',
  signal,
});

describe('safeFetch', () => {
  it('never connects when the name resolves into private space', async () => {
    let reached = false;
    const port = await listen((_request, response) => {
      reached = true;
      response.end();
    });

    // `localhost` stands in for a hostname repointed after it was validated.
    await expect(safeFetch(`http://localhost:${port}/`, init())).rejects.toThrow(
      /private address/,
    );
    expect(reached).toBe(false);
  });

  it('sends the exact body and reports the status and response text', async () => {
    let received = '';
    const port = await listen((request, response) => {
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => (received += chunk));
      request.on('end', () => {
        response.statusCode = 422;
        response.end('no thanks');
      });
    });

    // An IP literal skips the lookup; `assertSafeWebhookUrl` judges those.
    const response = await safeFetch(`http://127.0.0.1:${port}/`, init());

    expect(received).toBe('{"é":1}');
    expect(response.status).toBe(422);
    expect(await response.text()).toBe('no thanks');
  });

  it('returns a redirect instead of following it', async () => {
    const port = await listen((_request, response) => {
      response.writeHead(302, { location: 'http://169.254.169.254/' });
      response.end();
    });

    expect((await safeFetch(`http://127.0.0.1:${port}/`, init())).status).toBe(302);
  });

  it('rejects with the timeout, not a generic abort', async () => {
    const port = await listen(() => {});

    await expect(
      safeFetch(`http://127.0.0.1:${port}/`, init(AbortSignal.timeout(50))),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});

describe('publicOnlyLookup', () => {
  it('refuses loopback in both callback shapes', async () => {
    for (const all of [true, false]) {
      const error = await new Promise<Error | null>((resolve) =>
        publicOnlyLookup('localhost', { all }, (failure) => resolve(failure)),
      );
      expect(error?.message).toMatch(/private address/);
    }
  });
});
