import 'server-only';

import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { Readable } from 'node:stream';

import { env } from '@/server/core/config';

import { isPrivateAddress } from './url-guard';

/**
 * `fetch` for operator-supplied URLs, with the address check on the socket.
 *
 * `assertSafeWebhookUrl` resolves a hostname and judges the answer, but `fetch`
 * then resolves it again, so whoever runs that hostname's DNS could answer
 * publicly to the first lookup and `169.254.169.254` to the second. Here the
 * lookup that is judged *is* the one the socket dials: there is no second
 * answer to swap in. The hostname itself is untouched, so TLS still verifies
 * the certificate against it.
 *
 * Built on `node:https` because the global `fetch` offers no way in, and
 * carries only what a webhook needs: one request, a string body, no redirects.
 */
export interface SafeRequest {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

export type SafeFetch = (url: string, init: SafeRequest) => Promise<Response>;

/** Resolves like the default lookup, and fails if any answer is not public. */
export const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, found) => {
    const addresses = (found ?? []) as LookupAddress[];

    if (error || addresses.length === 0) {
      callback(error ?? new Error(`${hostname} does not resolve`), '', 0);
      return;
    }

    const blocked = env.WEBHOOK_ALLOW_INSECURE_TARGETS
      ? undefined
      : addresses.find(({ address }) => isPrivateAddress(address));

    if (blocked) {
      callback(
        new Error(`${hostname} resolves to a private address (${blocked.address})`),
        '',
        0,
      );
      return;
    }

    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};

export const safeFetch: SafeFetch = (url, init) =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;

    const outgoing = send(
      target,
      {
        method: init.method,
        headers: {
          ...init.headers,
          'Content-Length': String(Buffer.byteLength(init.body)),
        },
        lookup: publicOnlyLookup,
        // A pooled socket was checked for an earlier request, not this one.
        agent: false,
        signal: init.signal,
      },
      (incoming) => {
        const status = incoming.statusCode ?? 502;
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) incoming.resume();

        resolve(
          new Response(
            empty ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>),
            { status },
          ),
        );
      },
    );

    // An abort arrives as a generic AbortError; the reason says which kind.
    outgoing.on('error', (error) =>
      reject(init.signal.aborted ? init.signal.reason : error),
    );
    outgoing.end(init.body);
  });
