import { EventEmitter, once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { NativeRemedia } from '../../remedia-node/native.js';
import { EmbeddedNodeAdapter } from '../lib/embedded-node.js';
import { PlaybackSessionEvents, RemediaClient } from '../lib/index.js';
import type {
  DiscordGatewaySend,
  DiscordSessionOptions,
  RemediaClientEvents,
} from '../lib/types.js';
import type { GuildBackend } from '../lib/adapters.js';
import { FakeServerNode } from './helpers.js';

describe('hybrid embedded and remote node pool', () => {
  it.each([
    undefined,
    false,
    { enabled: true },
    {
      enabled: true,
      durationMs: 1000,
      prepareBeforeMs: 5000,
      curve: 'adaptive',
    },
  ] satisfies Array<DiscordSessionOptions['crossfade']>)(
    'reads effective embedded crossfade settings after connection: %j',
    async (crossfade) => {
      const restore = mockVoiceTransport();
      const node = embeddedNode();
      try {
        await node.start();
        const backend = node.createGuildSession(
          {
            guildId: '200000000000000001',
            channelId: '300000000000000001',
            userId: '100000000000000001',
            ...(crossfade === undefined ? {} : { crossfade }),
            enableFallbackSeeking: true,
          },
          () => {},
        );
        expect(backend.snapshot.crossfade).toBeNull();
        await backend.connect();
        expect(backend.snapshot.crossfade).toEqual(
          crossfade
            ? {
                enabled: true,
                durationMs: crossfade.durationMs ?? 5000,
                prepareBeforeMs: crossfade.prepareBeforeMs ?? 30000,
                curve: crossfade.curve ?? 'equalPower',
              }
            : null,
        );
        expect(backend.snapshot.fallbackSeeking).toBe(true);
        expect(backend.snapshot.processingMode).toBeNull();
        expect(backend.snapshot.source).toBeNull();
        expect(await backend.refresh()).toEqual(backend.snapshot);
      } finally {
        await node.close();
        restore();
      }
    },
  );

  it('requests preparation only for known Readable durations through the public session', async () => {
    const restore = mockVoiceTransport();
    const userId = '100000000000000001';
    const client: RemediaClient = await RemediaClient.create({
      botUserId: userId,
      nodes: [{ id: 'local', type: 'embedded' }],
      send: mockGateway((packet) => client.receive(packet)),
    });

    try {
      const crossfade = {
        enabled: true,
        durationMs: 5000,
        prepareBeforeMs: 30000,
        curve: 'equalPower',
      } as const;
      const session = client.createDiscordSession({
        guildId: '200000000000000001',
        channelId: '300000000000000001',
        userId,
        crossfade,
      });
      await session.connect();
      const requests: number[] = [];
      session.on('prepareRequested', ({ generation }) => {
        if (session.snapshot.crossfade?.enabled) requests.push(generation);
      });

      for (const [file, hint, expected] of [
        ['generated-tone-xing.mp3', 999, 313.469388],
        ['generated-tone.mp3', 313, 313],
        ['generated-tone.mp3', undefined, null],
      ] as const) {
        const bytes = await readFile(
          new URL(`../../../crates/remedia-core/tests/fixtures/${file}`, import.meta.url),
        );
        const stream = Readable.from([bytes], { objectMode: false });
        const completed = once(session, 'playbackCompleted');
        const info = await session.play(
          hint === undefined ? { stream } : { stream, durationHintMs: hint },
        );
        await completed;
        if (expected === null) expect(info.durationMs).toBeNull();
        else expect(info.durationMs).toBeCloseTo(expected);
        expect(session.snapshot.crossfade).toEqual(crossfade);
        expect(session.snapshot.source?.durationMs).toBe(info.durationMs);
        expect(session.snapshot.durationMs).toBe(info.durationMs);
      }
      expect(requests).toEqual([1, 2]);
    } finally {
      await client.close();
      restore();
    }
  });

  it('stages from an embedded prepareRequested snapshot and observes native promotion', async () => {
    const restore = mockVoiceTransport();
    const node = embeddedNode();
    const input = new PassThrough({ highWaterMark: 4096 });
    const outgoing = wave(20);
    const incoming = wave(10);
    const completions: unknown[] = [];

    try {
      await node.start();
      const backend = node.createGuildSession(
        {
          guildId: '200000000000000001',
          channelId: '300000000000000001',
          userId: '100000000000000001',
          crossfade: { enabled: true, durationMs: 1000 },
        },
        () => {},
      );
      await backend.connect();
      const prepared = new Promise<void>((resolve, reject) => {
        backend.once('prepareRequested', (event) => {
          if (!backend.snapshot.crossfade?.enabled) {
            reject(new Error('crossfade configuration missing during prepareRequested'));
            return;
          }
          const ready = once(backend, 'stageReady');
          void backend
            .stageNext(
              { buffer: incoming },
              {
                entryId: 'next',
                queueRevision: 1,
                expectedGeneration: event.generation,
              },
            )
            .then(() => ready)
            .then(() => resolve(), reject);
        });
      });
      backend.on('playbackCompleted', (event) => completions.push(event));
      input.write(outgoing.subarray(0, 512 * 1024));
      await backend.play({ stream: input });
      await prepared;
      expect(backend.snapshot.durationMs).toBe(20000);
      expect(backend.snapshot.processingMode).toBe('transcoding');
      expect(backend.snapshot.source?.durationMs).toBe(20000);
      expect(backend.snapshot.staged?.entryId).toBe('next');

      const promoted = new Promise<void>((resolve) => {
        backend.on('playbackStarted', (event) => {
          if (event.transition?.type === 'crossfade') resolve();
        });
      });
      input.end(outgoing.subarray(512 * 1024));
      await promoted;
      await expect.poll(() => backend.state).toBe('completed');
      expect(backend.snapshot.generation).toBe(2);
      expect(backend.snapshot.source?.durationMs).toBe(10000);
      expect(backend.snapshot.durationMs).toBe(10000);
      expect(completions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            generation: 1,
            continuation: { type: 'promoted', generation: 2, entryId: 'next' },
          }),
          expect.objectContaining({ generation: 2 }),
        ]),
      );
    } finally {
      await node.close();
      input.destroy();
      restore();
    }
  });

  it('distributes sticky guild assignments across one embedded and two remote nodes', async () => {
    const serverA = await FakeServerNode.listen({ id: 'hybrid-a', playersMaximum: 2 });
    const serverB = await FakeServerNode.listen({ id: 'hybrid-b', playersMaximum: 2 });
    const client = await RemediaClient.create({
      botUserId: serverA.botUserId,
      nodes: [
        { type: 'embedded', id: 'embedded', capacity: 2 },
        {
          type: 'remote',
          id: 'remote-a',
          url: serverA.url,
          auth: { username: 'bot', password: 'secret' },
          capacity: 2,
        },
        {
          type: 'remote',
          id: 'remote-b',
          url: serverB.url,
          auth: { username: 'bot', password: 'secret' },
          capacity: 2,
        },
      ],
      send: () => undefined,
    });
    const sessions: Array<{
      session: ReturnType<RemediaClient['createDiscordSession']>;
      backend: GuildBackend;
    }> = [];
    try {
      expect(client.nodes.find((node) => node.id === 'embedded')?.status).toBe('healthy');
      const runtime = client as unknown as {
        resolveBackend(
          options: DiscordSessionOptions,
          onDispose: () => void,
        ): Promise<GuildBackend>;
        releaseSession(session: ReturnType<RemediaClient['createDiscordSession']>): void;
      };
      for (let index = 1; index <= 3; index += 1) {
        const session = client.createDiscordSession({
          guildId: `20000000000000000${index}`,
          channelId: `30000000000000000${index}`,
          userId: '100000000000000001',
        });
        const backend = await runtime.resolveBackend(
          { guildId: session.guildId, channelId: session.channelId, userId: session.userId },
          () => runtime.releaseSession(session),
        );
        sessions.push({ session, backend });
      }
      expect(sessions.map(({ backend }) => backend.nodeType)).toEqual([
        'embedded',
        'remote',
        'remote',
      ]);
      expect(new Set(sessions.map(({ backend }) => backend.nodeId)).size).toBe(3);
      expect(client.assignments.map(({ nodeId }) => nodeId)).toEqual([
        'embedded',
        'remote-a',
        'remote-b',
      ]);
      for (const { backend } of sessions) {
        expect(typeof backend.play).toBe('function');
        expect(typeof backend.pause).toBe('function');
        expect(typeof backend.resume).toBe('function');
        expect(typeof backend.setFilterGraph).toBe('function');
        expect(typeof backend.setVolume).toBe('function');
      }

      const remotePlayback = sessions[1]!.backend;
      await remotePlayback.connectWithCredentials?.({
        sessionId: 'voice-session-hybrid',
        token: 'voice-token-hybrid',
        endpoint: 'voice.example.test:443',
      });

      const embeddedFilterChange = onceBackendEvent(
        sessions[0]!.backend,
        PlaybackSessionEvents.filterChanged,
      );
      const remoteFilterChange = onceBackendEvent(
        remotePlayback,
        PlaybackSessionEvents.filterChanged,
      );
      await Promise.all([
        sessions[0]!.backend.setFilterGraph('anull'),
        remotePlayback.setFilterGraph('anull'),
      ]);
      const [embeddedFilterEvent, remoteFilterEvent] = await Promise.all([
        embeddedFilterChange,
        remoteFilterChange,
      ]);
      for (const key of [
        'sessionId',
        'guildId',
        'nodeId',
        'generation',
        'previousGraph',
        'graph',
      ]) {
        expect(embeddedFilterEvent).toHaveProperty(key);
        expect(remoteFilterEvent).toHaveProperty(key);
      }
      expect(embeddedFilterEvent).toMatchObject({
        nodeId: 'embedded',
        guildId: sessions[0]!.session.guildId,
        previousGraph: null,
        graph: 'anull',
      });
      expect(remoteFilterEvent).toMatchObject({
        nodeId: 'remote-a',
        guildId: sessions[1]!.session.guildId,
        previousGraph: null,
        graph: 'anull',
      });

      const embeddedVolumeChange = onceBackendEvent(
        sessions[0]!.backend,
        PlaybackSessionEvents.volumeChanged,
      );
      const remoteVolumeChange = onceBackendEvent(
        remotePlayback,
        PlaybackSessionEvents.volumeChanged,
      );
      await Promise.all([sessions[0]!.backend.setVolume(0.75), remotePlayback.setVolume(0.75)]);
      const [embeddedVolumeEvent, remoteVolumeEvent] = await Promise.all([
        embeddedVolumeChange,
        remoteVolumeChange,
      ]);
      for (const key of [
        'sessionId',
        'guildId',
        'nodeId',
        'generation',
        'previousVolume',
        'volume',
      ]) {
        expect(embeddedVolumeEvent).toHaveProperty(key);
        expect(remoteVolumeEvent).toHaveProperty(key);
      }
      expect(embeddedVolumeEvent).toMatchObject({
        nodeId: 'embedded',
        previousVolume: 1,
        volume: 0.75,
      });
      expect(remoteVolumeEvent).toMatchObject({
        nodeId: 'remote-a',
        previousVolume: 1,
        volume: 0.75,
      });

      await remotePlayback.play({ url: 'https://media.example.test/hybrid.mp3' });
      await remotePlayback.setFilterGraph('bass=gain=8');
      await remotePlayback.setVolume(0.75);
      await remotePlayback.pause();
      await remotePlayback.resume();
      await remotePlayback.seek(1_000);
      await remotePlayback.stop();
      await expect(remotePlayback.wait()).resolves.toMatchObject({ state: 'stopped' });
      expect(serverA.allocatedGuildCount).toBe(1);

      await sessions[1]!.backend.dispose();
      await sessions[1]!.session.dispose();
      expect(client.getAssignment(sessions[1]!.session.guildId)).toBeUndefined();
      expect(client.nodes.find((node) => node.id === 'remote-a')?.assignedGuilds).toEqual([]);
      expect(serverA.allocatedGuildCount).toBe(0);

      await sessions[0]!.backend.dispose();
      await sessions[0]!.session.dispose();
      const replacement = client.createDiscordSession({
        guildId: sessions[0]!.session.guildId,
        channelId: sessions[0]!.session.channelId,
        userId: sessions[0]!.session.userId,
      });
      const replacementBackend = await runtime.resolveBackend(
        {
          guildId: replacement.guildId,
          channelId: replacement.channelId,
          userId: replacement.userId,
        },
        () => runtime.releaseSession(replacement),
      );
      expect(replacementBackend.nodeType).toBe('embedded');
      await replacementBackend.dispose();
      await replacement.dispose();

      const disconnected = onceEvent(client, 'nodeDisconnected');
      await serverA.close();
      await expect(disconnected).resolves.toMatchObject({ node: { id: 'remote-a' } });
      expect(client.nodes.find((node) => node.id === 'embedded')?.status).toBe('healthy');
      expect(client.nodes.find((node) => node.id === 'remote-b')?.status).toBe('healthy');
      await sessions[2]!.backend.connectWithCredentials?.({
        sessionId: 'voice-session-remote-b',
        token: 'voice-token-remote-b',
        endpoint: 'voice.example.test:443',
      });
      await expect(
        sessions[2]!.backend.play({ url: 'https://media.example.test/isolated.mp3' }),
      ).resolves.toMatchObject({ generation: 1 });
    } finally {
      for (const { backend, session } of sessions) {
        await backend.dispose().catch(() => undefined);
        await session.dispose().catch(() => undefined);
      }
      await client.close();
      await serverA.close();
      await serverB.close();
    }
  });
});

// Replace only Discord transport. Playback, probing, configuration and event delivery use Rust.
function mockVoiceTransport(): () => void {
  vi.spyOn(NativeRemedia.prototype, 'connectVoice').mockImplementation(async function (
    this: NativeRemedia,
  ) {
    const playbackId = this.createPlaybackSession();
    return { voiceId: playbackId, playbackId };
  });
  vi.spyOn(NativeRemedia.prototype, 'voiceState').mockReturnValue('connected');
  vi.spyOn(NativeRemedia.prototype, 'voiceError').mockReturnValue(null);
  vi.spyOn(NativeRemedia.prototype, 'disconnectVoice').mockImplementation(async function (
    this: NativeRemedia,
    id,
  ) {
    await this.disposePlaybackSession(id);
  });
  vi.spyOn(NativeRemedia.prototype, 'releaseVoiceSession').mockImplementation(() => {});
  return () => vi.restoreAllMocks();
}

function mockGateway(receive: (packet: unknown) => void): DiscordGatewaySend {
  return (guildId, payload) => {
    if (payload.d.channel_id === null) return;
    queueMicrotask(() => {
      receive({
        op: 0,
        t: 'VOICE_STATE_UPDATE',
        s: 1,
        d: {
          guild_id: guildId,
          channel_id: payload.d.channel_id,
          user_id: '100000000000000001',
          session_id: 'test-voice',
        },
      });
      receive({
        op: 0,
        t: 'VOICE_SERVER_UPDATE',
        s: 2,
        d: {
          guild_id: guildId,
          token: 'test-token',
          endpoint: 'voice.example.test',
        },
      });
    });
  };
}

function embeddedNode(): EmbeddedNodeAdapter {
  const node = new EmbeddedNodeAdapter(
    { id: 'embedded' },
    mockGateway((packet) => node.receive(packet)),
    () => {},
  );
  return node;
}

function wave(seconds: number): Buffer {
  const samples = seconds * 48000;
  const bytes = Buffer.alloc(56 + samples * 2);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(48000, 24);
  bytes.writeUInt32LE(96000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  // The fact chunk carries a sample count even when the input has no seekable byte size.
  bytes.write('fact', 36);
  bytes.writeUInt32LE(4, 40);
  bytes.writeUInt32LE(samples, 44);
  bytes.write('data', 48);
  bytes.writeUInt32LE(samples * 2, 52);
  for (let index = 0; index < samples; index++) {
    bytes.writeInt16LE(
      Math.round(Math.sin((index * 2 * Math.PI * 440) / 48000) * 10000),
      56 + index * 2,
    );
  }
  return bytes;
}

function onceBackendEvent(backend: GuildBackend, event: string): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const emitter = backend as unknown as EventEmitter;
    const listener = (payload: Record<string, unknown>): void => {
      emitter.off(event, listener);
      resolve(payload);
    };
    emitter.once(event, listener);
  });
}

function onceEvent<Event extends keyof RemediaClientEvents>(
  client: RemediaClient,
  event: Event,
): Promise<RemediaClientEvents[Event][0]> {
  return new Promise((resolve) => {
    const listener = (...args: RemediaClientEvents[Event]): void => {
      client.off(event, listener as never);
      resolve(args[0]!);
    };
    client.on(event, listener as never);
  });
}

it('delegates disposable probes to the embedded engine without guild assignments', async () => {
  const client = await RemediaClient.create({
    nodes: [{ type: 'embedded', id: 'native' }],
    send: () => undefined,
  });
  try {
    const bytes = await readFile(
      new URL('../../../crates/remedia-core/tests/fixtures/generated-tone.mp3', import.meta.url),
    );
    const info = await client.probe({ stream: Readable.from([bytes]) });
    expect(info.codec).toMatch(/^mp3/);
    expect(client.assignments).toEqual([]);
  } finally {
    await client.close();
  }
});
