import type { Http2Session } from 'node:http2';
import net, { type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../../../../test/eventually.js';
import {
  finishResponse,
  grpcFrame,
  startGrpcServer,
  startResponse,
  type GrpcTestServer,
} from '../../../../test/grpc-server.js';
import { providerAt } from '../../../../test/provider-at.js';
import type { ProviderEntry } from '../rpc-config.js';
import { GrpcChannels, GrpcStatusError } from './channels.js';

const PATH = '/test.Service/Call';

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function text(payload: Uint8Array): string {
  return new TextDecoder().decode(payload);
}

describe('GrpcChannels', () => {
  let server: GrpcTestServer;
  let provider: ProviderEntry;
  let channels: GrpcChannels;

  beforeEach(async () => {
    server = await startGrpcServer();
    provider = providerAt(server.url, {
      transport: 'grpc',
      headers: { 'x-token': 'secret-token' },
    });
    channels = new GrpcChannels();
  });

  afterEach(async () => {
    channels.close();
    await server.close();
  });

  describe('unary', () => {
    const call = (signal = new AbortController().signal): Promise<Uint8Array> =>
      channels.unary(provider, PATH, bytes('ping'), signal);

    it('sends the framed request with the provider headers and returns the response', async () => {
      let received = Buffer.alloc(0);
      let token: unknown;
      server.handle = (stream, headers) => {
        token = headers['x-token'];
        stream.on('data', (chunk: Buffer) => {
          received = Buffer.concat([received, chunk]);
        });
        stream.on('end', () => {
          startResponse(stream);
          stream.write(grpcFrame('pong'));
          finishResponse(stream, 0);
        });
      };

      expect(text(await call())).toBe('pong');
      expect(received).toEqual(grpcFrame('ping'));
      expect(token).toBe('secret-token');
    });

    it('gives each provider a connection of its own, also when both have one name', async () => {
      await using resources = new AsyncDisposableStack();
      const other = resources.adopt(await startGrpcServer(), (server) => server.close());
      const tokens: unknown[] = [];
      other.handle = (stream, headers) => {
        tokens.push(headers['x-token']);
        startResponse(stream);
        stream.write(grpcFrame('other pong'));
        finishResponse(stream, 0);
      };
      server.handle = (stream) => {
        startResponse(stream);
        stream.write(grpcFrame('pong'));
        finishResponse(stream, 0);
      };
      await call();

      const namesake = { ...provider, url: other.url, headers: { 'x-token': 'other-token' } };
      const answer = await channels.unary(
        namesake,
        PATH,
        bytes('ping'),
        new AbortController().signal,
      );

      expect(text(answer)).toBe('other pong');
      expect(tokens).toEqual(['other-token']);
    });

    it('opens a new connection after one that did not answer in time', async () => {
      const connections = new Set<unknown>();
      server.handle = (stream) => {
        connections.add(stream.session);
        if (connections.size === 1) return;
        startResponse(stream);
        stream.write(grpcFrame('pong'));
        finishResponse(stream, 0);
      };

      await expect(call(AbortSignal.timeout(50))).rejects.toThrow('timeout');

      expect(text(await call())).toBe('pong');
      expect(connections.size).toBe(2);
    });

    it('unpacks a gzip response', async () => {
      server.handle = (stream) => {
        startResponse(stream, { 'grpc-encoding': 'gzip' });
        stream.write(grpcFrame('packed', true));
        finishResponse(stream, 0);
      };

      expect(text(await call())).toBe('packed');
    });

    it('rejects with the status the server sent', async () => {
      server.handle = (stream) => {
        startResponse(stream);
        finishResponse(stream, 5, 'no such block');
      };

      const error = await call().catch((err: unknown) => err);

      expect(error).toBeInstanceOf(GrpcStatusError);
      expect(error).toMatchObject({ status: 5, message: 'gRPC status 5: no such block' });
    });

    it('takes over the text of a status as one line', async () => {
      server.handle = (stream) => {
        startResponse(stream);
        finishResponse(stream, 5, 'no such\0block\r\n');
      };

      await expect(call()).rejects.toThrow(new GrpcStatusError(5, 'no such block '));
    });

    it('rejects a status sent in the headers without a body', async () => {
      server.handle = (stream) => {
        stream.respond({ ':status': 200, 'grpc-status': '16' }, { endStream: true });
      };

      await expect(call()).rejects.toMatchObject({ status: 16 });
    });

    it('rejects a response that ends without a status', async () => {
      server.handle = (stream) => {
        stream.respond({ ':status': 200 });
        stream.end(grpcFrame('half an answer'));
      };

      await expect(call()).rejects.toThrow('without a gRPC status');
    });

    it('says so when the server closes the call without a response', async () => {
      server.handle = (stream) => {
        stream.close();
      };

      await expect(call()).rejects.toThrow('got no response');
    });

    it('rejects a response without a message', async () => {
      server.handle = (stream) => {
        startResponse(stream);
        finishResponse(stream, 0);
      };

      await expect(call()).rejects.toThrow('Empty gRPC response');
    });

    it.each([
      ['HTTP 429', { ':status': 429 }],
      ['RESOURCE_EXHAUSTED', { ':status': 200, 'grpc-status': '8' }],
    ])('reports %s as a rate limit', async (_name, headers) => {
      server.handle = (stream) => {
        stream.respond(headers, { endStream: true });
      };

      await expect(call()).rejects.toMatchObject({ name: 'RateLimitedError' });
    });

    it('passes on how long the server asks to wait', async () => {
      server.handle = (stream) => {
        stream.respond({ ':status': 429, 'retry-after': '20' }, { endStream: true });
      };

      await expect(call()).rejects.toMatchObject({ retryAfterMs: 20_000 });
    });

    it('rejects when the caller gives up', async () => {
      const controller = new AbortController();
      server.handle = () => {
        controller.abort(new Error('too slow'));
      };

      await expect(call(controller.signal)).rejects.toThrow('too slow');
    });
  });

  it('survives a connection that fails after the call was given up', async () => {
    const sockets: net.Socket[] = [];
    const mute = net.createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => mute.listen(0, '127.0.0.1', resolve));
    const port = String((mute.address() as AddressInfo).port);
    const handshaking = { ...provider, name: 'mute', url: `https://127.0.0.1:${port}` };

    await expect(
      channels.unary(handshaking, PATH, bytes(''), AbortSignal.timeout(50)),
    ).rejects.toThrow();
    for (const socket of sockets) socket.resetAndDestroy();
    await new Promise((resolve) => setTimeout(resolve, 50));

    mute.close();
  });

  describe('openStream', () => {
    it('delivers messages one at a time and in order, however they are split', async () => {
      const wire = Buffer.concat(['a', 'bb', 'ccc'].map((message) => grpcFrame(message)));
      server.handle = (stream) => {
        startResponse(stream);
        stream.write(wire.subarray(0, 8));
        setTimeout(() => {
          stream.write(wire.subarray(8));
          finishResponse(stream, 0);
        }, 20);
      };
      const seen: string[] = [];
      let running = 0;
      let mostAtOnce = 0;

      const stream = channels.openStream(provider, PATH, {
        signal: new AbortController().signal,
        async onMessage(payload) {
          running += 1;
          mostAtOnce = Math.max(mostAtOnce, running);
          await new Promise((resolve) => setTimeout(resolve, 5));
          seen.push(text(payload));
          running -= 1;
        },
      });
      stream.end();
      await stream.done;

      expect(seen).toEqual(['a', 'bb', 'ccc']);
      expect(mostAtOnce).toBe(1);
    });

    it('sends more messages while the stream is open', async () => {
      server.handle = (stream) => {
        startResponse(stream);
        stream.on('data', (chunk: Buffer) => stream.write(chunk));
        stream.on('end', () => {
          finishResponse(stream, 0);
        });
      };
      const seen: string[] = [];

      const stream = channels.openStream(provider, PATH, {
        signal: new AbortController().signal,
        onMessage(payload) {
          seen.push(text(payload));
          if (seen.length === 1) stream.send(bytes('second'));
          else stream.end();
          return Promise.resolve();
        },
      });
      stream.send(bytes('first'));
      await stream.done;

      expect(seen).toEqual(['first', 'second']);
    });

    it('resolves without delivering anything more once aborted', async () => {
      const controller = new AbortController();
      server.handle = (stream) => {
        startResponse(stream);
        stream.write(Buffer.concat([grpcFrame('one'), grpcFrame('two')]));
      };
      const seen: string[] = [];

      const stream = channels.openStream(provider, PATH, {
        signal: controller.signal,
        onMessage(payload) {
          seen.push(text(payload));
          controller.abort();
          return Promise.resolve();
        },
      });
      await stream.done;

      expect(seen).toEqual(['one']);
    });

    it('rejects and cancels the call when a message cannot be handled', async () => {
      let cancelled: Promise<void> | undefined;
      server.handle = (stream) => {
        cancelled = new Promise((resolve) => stream.on('close', resolve));
        startResponse(stream);
        stream.write(grpcFrame('bad'));
      };

      const stream = channels.openStream(provider, PATH, {
        signal: new AbortController().signal,
        onMessage: () => Promise.reject(new Error('cannot store it')),
      });

      await expect(stream.done).rejects.toThrow('cannot store it');
      await cancelled;
    });

    it('rejects when the server goes silent', async () => {
      server.handle = (stream) => {
        startResponse(stream);
        stream.write(grpcFrame('last words'));
      };

      const stream = channels.openStream(provider, PATH, {
        signal: new AbortController().signal,
        silenceTimeoutMs: 40,
        onMessage: () => Promise.resolve(),
      });

      await expect(stream.done).rejects.toThrow('silent for 40 ms');
    });

    it('opens a new connection after the server went silent', async () => {
      const connections = new Set<unknown>();
      server.handle = (stream) => {
        connections.add(stream.session);
        startResponse(stream);
      };
      const listen = (): Promise<void> =>
        channels.openStream(provider, PATH, {
          signal: new AbortController().signal,
          silenceTimeoutMs: 40,
          onMessage: () => Promise.resolve(),
        }).done;

      await expect(listen()).rejects.toThrow('silent');
      await expect(listen()).rejects.toThrow('silent');

      expect(connections.size).toBe(2);
    });

    it('rejects a message that was cut off, even with a good status', async () => {
      server.handle = (stream) => {
        startResponse(stream);
        stream.write(grpcFrame('cut off here').subarray(0, 9));
        finishResponse(stream, 0);
      };

      const { done } = channels.openStream(provider, PATH, {
        signal: new AbortController().signal,
        onMessage: () => Promise.resolve(),
      });

      await expect(done).rejects.toThrow('cut off');
    });

    it('reports the status of a call the server ended while a message was handled', async () => {
      server.handle = (stream) => {
        startResponse(stream);
        for (const letter of ['a', 'b']) stream.write(grpcFrame(letter.repeat(5_000)));
        finishResponse(stream, 8, 'lagged to send an update');
        stream.on('wantTrailers', () => {
          setImmediate(() => stream.session?.destroy());
        });
      };

      const { done } = channels.openStream(provider, PATH, {
        signal: new AbortController().signal,
        onMessage: () => new Promise((resolve) => setTimeout(resolve, 60)),
      });

      await expect(done).rejects.toThrow('lagged to send an update');
    });

    it('does not take its own slow handling for silence', async () => {
      server.handle = (stream) => {
        startResponse(stream);
        stream.write(grpcFrame('slow to handle'));
        setTimeout(() => stream.write(grpcFrame('still here')), 100);
        stream.resume();
        stream.on('end', () => {
          finishResponse(stream, 0);
        });
      };
      const seen: string[] = [];

      const stream = channels.openStream(provider, PATH, {
        signal: new AbortController().signal,
        silenceTimeoutMs: 200,
        async onMessage(payload) {
          await new Promise((resolve) => setTimeout(resolve, 300));
          seen.push(text(payload));
          if (seen.length === 2) stream.end();
        },
      });
      await stream.done;

      expect(seen).toEqual(['slow to handle', 'still here']);
    });

    it('rejects when the connection drops, and connects again on the next call', async () => {
      server.handle = (stream) => {
        startResponse(stream);
        stream.write(grpcFrame('then gone'));
        setTimeout(() => stream.session?.destroy(), 10);
      };
      const options = {
        signal: new AbortController().signal,
        onMessage: () => Promise.resolve(),
      };

      await expect(channels.openStream(provider, PATH, options).done).rejects.toThrow();

      server.handle = (stream) => {
        startResponse(stream);
        stream.write(grpcFrame('back'));
        finishResponse(stream, 0);
      };
      expect(text(await channels.unary(provider, PATH, bytes(''), options.signal))).toBe('back');
    });

    it('opens a new connection once the server says it is going away', async () => {
      const connections = new Set<unknown>();
      server.handle = (stream) => {
        connections.add(stream.session);
        stream.session?.goaway();
        startResponse(stream);
        stream.write(grpcFrame('bye'));
        finishResponse(stream, 0);
      };
      const { signal } = new AbortController();

      await channels.unary(provider, PATH, bytes(''), signal);
      await channels.unary(provider, PATH, bytes(''), signal);

      expect(connections.size).toBe(2);
    });

    it('lets the server send megabytes ahead on the stream and on its connection', async () => {
      let session: Http2Session | undefined;
      server.handle = (stream) => {
        ({ session } = stream);
        startResponse(stream);
      };
      const controller = new AbortController();

      const { done } = channels.openStream(provider, PATH, {
        signal: controller.signal,
        onMessage: () => Promise.resolve(),
      });

      await eventually(() => {
        expect(session?.remoteSettings.initialWindowSize).toBe(4 * 1024 * 1024);
        expect(session?.state.remoteWindowSize).toBeGreaterThan(1024 * 1024);
      });
      controller.abort();
      await done;
    });

    it('ignores messages sent after the stream is over', async () => {
      server.handle = (stream) => {
        startResponse(stream);
        stream.write(grpcFrame('all there is'));
        finishResponse(stream, 0);
      };

      const stream = channels.openStream(provider, PATH, {
        signal: new AbortController().signal,
        onMessage: () => Promise.resolve(),
      });
      await stream.done;

      expect(() => {
        stream.send(bytes('too late'));
      }).not.toThrow();
    });

    it('rejects when nothing listens at the address', async () => {
      const unreachable = { ...provider, name: 'unreachable', url: 'http://127.0.0.1:1' };

      const { done } = channels.openStream(unreachable, PATH, {
        signal: new AbortController().signal,
        onMessage: () => Promise.resolve(),
      });

      await expect(done).rejects.toThrow('ECONNREFUSED');
    });
  });
});
