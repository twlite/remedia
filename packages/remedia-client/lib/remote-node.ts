import { WebSocket } from 'ws';
import { RemediaEventEmitter } from './events.js';
import { PlaybackClock } from './playback-clock.js';
import {
  PlaybackSessionEvents as PlaybackEvent,
  VoiceSessionEvents as VoiceEvent,
} from './types.js';
import {
  DiscordBotMismatchError,
  NodeUnavailableError,
  PluginOperationsUnsupportedError,
  ProtocolError,
  RemediaRpcError,
  SessionLostError,
  UnsupportedMediaSourceError,
  asError,
} from './errors.js';
import { parseRemoteEndpoint } from './endpoint.js';
import { RpcClient, type RpcLifecycleEvent } from './rpc.js';
import type {
  AudioStreamInfo,
  DiscordSessionOptions,
  JsonValue,
  MediaSource,
  NodeSnapshot,
  NodeStatistics,
  NodeStatus,
  PlaybackCompletion,
  PlaybackPosition,
  PlaybackSnapshot,
  PlaybackState,
  PluginExecuteResult,
  PluginHostDescriptor,
  PluginHostStatus,
  PluginOperationDescriptor,
  RemoteNodeConfig,
  ServerLifecycleEvent,
  VoiceConnectionState,
} from './types.js';
import type { GuildBackend, GuildBackendEvents, NodeAdapter } from './adapters.js';
import type { SeekOptions } from './types.js';

const PROTOCOL_VERSION = 1;
const MAX_TERMINAL_EVENTS = 128;
const RESUME_ATTEMPTS = 4;
const HEARTBEAT_INTERVAL_MS = 20_000;
const HEARTBEAT_TIMEOUT_MS = 10_000;
// Voice WebSocket, UDP discovery and mandatory DAVE negotiation may outlast ordinary RPCs.
// Keep this above the server's voice.connect deadline (75 seconds).
const VOICE_CONNECT_RPC_TIMEOUT_MS = 80_000;

export const RemoteNodeEvent = {
  status: 'status',
  lifecycle: 'lifecycle',
  resumed: 'resumed',
  sessionLost: 'sessionLost',
  guildLost: 'guildLost',
} as const;

const RemoteProtocolEvents = {
  voiceStateChanged: 'voice.state_changed',
  voiceFailed: 'voice.failed',
  playerStarted: 'player.started',
  playerCompleted: 'player.completed',
  playerFailed: 'player.failed',
  playerStopped: 'player.stopped',
  playerPaused: 'player.paused',
  playerResumed: 'player.resumed',
  playerSeeked: 'player.seeked',
  playerFilterChanged: 'player.filter_changed',
  playerVolumeChanged: 'player.volume_changed',
  playerPrepareRequested: 'player.prepare_requested',
  playerStageReady: 'player.stage_ready',
  playerStageFailed: 'player.stage_failed',
  playerStageInvalidated: 'player.stage_invalidated',
  playerTransitionCancelled: 'player.transition_cancelled',
} as const;

interface RemoteNodeEvents {
  [RemoteNodeEvent.status]: [{ snapshot: NodeSnapshot; error: Error | null }];
  [RemoteNodeEvent.lifecycle]: [ServerLifecycleEvent];
  [RemoteNodeEvent.resumed]: [{ snapshot: NodeSnapshot; guildIds: readonly string[] }];
  [RemoteNodeEvent.sessionLost]: [
    { snapshot: NodeSnapshot; guildIds: readonly string[]; reason: string },
  ];
  [RemoteNodeEvent.guildLost]: [{ guildId: string }];
}

interface NodeInfo {
  nodeId: string;
  version: string;
  protocolVersion: number;
  capabilities?: import('./types.js').NodeCapabilities;
}

interface NodeStatsResult {
  nodeId: string;
  protocolVersion: number;
  players: { active: number; maximum: number };
  connections?: { active: number; maximum: number };
  playback?: { activeSessions?: number };
  transportHealth?: string;
  processingHealth?: string;
  cpu?: Record<string, number | null>;
  memory?: Record<string, number | null>;
  resources?: import('./types.js').ProcessResourceStatistics;
}

interface NodeHealthResult {
  status: string;
}

interface GuildSnapshot {
  guildSessionId: string;
  guildId: string;
  botUserId: string;
  playback: Record<string, unknown>;
  voiceState: string | null;
}

interface PlaybackWaiter {
  guildId: string;
  generation: number;
  resolve(value: PlaybackCompletion): void;
  reject(error: Error): void;
}

export interface RemoteNodeOptions {
  config: RemoteNodeConfig;
  botUserId: string;
  requestTimeoutMs: number;
  maxPendingRequests: number;
}

/** Direct protocol-v1 adapter for one resumable remedia-server node. */
export class RemoteNodeAdapter
  extends RemediaEventEmitter<RemoteNodeEvents>
  implements NodeAdapter
{
  readonly id: string;
  readonly type = 'remote' as const;
  readonly #endpoint: ReturnType<typeof parseRemoteEndpoint>;
  readonly #requestTimeoutMs: number;
  readonly #maxPendingRequests: number;
  readonly #guilds = new Set<string>();
  readonly #terminal = new Map<string, PlaybackCompletion>();
  readonly #waiters = new Set<PlaybackWaiter>();
  #status: NodeStatus = 'connecting';
  #serverNodeId: string | null = null;
  #version: string | null = null;
  #protocolVersion: number | null = null;
  #capabilities: import('./types.js').NodeCapabilities | undefined;
  #statistics: NodeStatistics | null = null;
  #lastError: string | null = null;
  #socket: WebSocket | undefined;
  #openingSocket: WebSocket | undefined;
  #rpc: RpcClient | undefined;
  #sessionId: string | undefined;
  #resumeCredential: string | undefined;
  readonly #botUserId: string;
  #lastSequence = 0;
  #closed = false;
  #connecting = false;
  #connectWork: Promise<void> | undefined;
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  #lastPongAt = 0;
  #reconnectTask: Promise<void> | undefined;
  #knownGuildSnapshots = new Map<string, GuildSnapshot>();
  #lostGuilds = new Set<string>();
  #pendingDestroyGuilds = new Set<string>();
  #pendingVoiceDisconnects = new Set<string>();
  readonly #backends = new Map<string, RemoteGuildBackend>();
  #capacityOverride: number | undefined;

  constructor(options: RemoteNodeOptions) {
    super();
    // Each live guild session subscribes to node lifecycle events, so listener count scales with
    // the node's configured player capacity.
    this.setMaxListeners(0);
    this.id = options.config.id;
    if (!isSnowflake(options.botUserId)) {
      throw new TypeError('remote node botUserId must be a positive decimal Discord snowflake');
    }
    this.#botUserId = options.botUserId;
    this.#endpoint = parseRemoteEndpoint(options.config.url, options.config.auth);
    this.#requestTimeoutMs = options.requestTimeoutMs;
    this.#maxPendingRequests = options.maxPendingRequests;
    this.#capacityOverride = options.config.capacity;
    if (
      this.#capacityOverride !== undefined &&
      (!Number.isSafeInteger(this.#capacityOverride) || this.#capacityOverride < 1)
    ) {
      throw new RangeError(`capacity for node ${this.id} must be a positive safe integer`);
    }
  }

  get snapshot(): NodeSnapshot {
    return {
      id: this.id,
      type: this.type,
      status: this.#status,
      nodeId: this.#serverNodeId,
      version: this.#version,
      protocolVersion: this.#protocolVersion,
      ...(this.#capabilities ? { capabilities: this.#capabilities } : {}),
      statistics: this.#statistics,
      capacity: this.#capacityOverride ?? this.#statistics?.playersMaximum ?? 0,
      assignedGuilds: [...this.#guilds],
      lastError: this.#lastError,
    };
  }

  get status(): NodeStatus {
    return this.#status;
  }

  get botUserId(): string {
    return this.#botUserId;
  }

  get assignedGuilds(): ReadonlySet<string> {
    return this.#guilds;
  }

  get authenticatedBotUserId(): string {
    return this.#botUserId;
  }

  receive(_packet: unknown): void {
    // The high-level client routes Gateway dispatches to the matching guild session.
  }

  createGuildSession(options: DiscordSessionOptions, onDispose: () => void): GuildBackend {
    if (this.#backends.has(options.guildId)) {
      throw new Error(`guild ${options.guildId} is already assigned to node ${this.id}`);
    }
    let backend: RemoteGuildBackend | undefined;
    backend = new RemoteGuildBackend(this, options, () => {
      if (this.#backends.get(options.guildId) === backend) this.#backends.delete(options.guildId);
      onDispose();
    });
    this.#backends.set(options.guildId, backend);
    return backend;
  }

  async releaseGuild(guildId: string): Promise<void> {
    const backend = this.#backends.get(guildId);
    if (backend) await backend.dispose();
    else await this.destroyGuild(guildId);
  }

  async start(): Promise<void> {
    if (this.#closed) return;
    try {
      await this.#runConnect();
    } catch (error) {
      if (this.#closed) return;
      this.#setStatus('disconnected', asError(error));
      if (isRetryableConnectionError(error)) this.#scheduleReconnect();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    const rpc = this.#rpc;
    const socket = this.#socket ?? this.#openingSocket;
    this.#rpc = undefined;
    this.#socket = undefined;
    this.#openingSocket = undefined;
    if (rpc && socket?.readyState === WebSocket.OPEN && !this.#connecting) {
      await rpc.request('client.close', {}).catch(() => undefined);
    }
    rpc?.fail(new NodeUnavailableError(this.id, 'was closed'));
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      else socket.close(1000, 'client shutdown');
    }
    await this.#connectWork?.catch(() => undefined);
    for (const waiter of this.#waiters)
      waiter.reject(new NodeUnavailableError(this.id, 'was closed'));
    this.#waiters.clear();
    this.#setStatus('closed', null);
  }

  async createGuild(
    guildId: string,
    crossfade?: import('./types.js').SessionCrossfadeOptions | false,
    enableFallbackSeeking?: boolean,
  ): Promise<GuildSnapshot> {
    this.#assertHealthy();
    if (this.#lostGuilds.has(guildId)) {
      throw new SessionLostError(
        this.id,
        [guildId],
        'the guild assignment belonged to an expired client session',
      );
    }
    if (this.#guilds.has(guildId)) return this.getGuild(guildId);
    this.#clearTerminalForGuild(guildId);
    const result = parseGuildSnapshot(
      await this.request<unknown>('guild.create', {
        guildId,
        ...(crossfade ? { crossfade } : {}),
        ...(enableFallbackSeeking ? { enableFallbackSeeking: true } : {}),
      }),
      this.id,
    );
    this.#guilds.add(guildId);
    this.#knownGuildSnapshots.set(guildId, result);
    await this.refreshStatistics();
    return result;
  }

  async getGuild(guildId: string): Promise<GuildSnapshot> {
    this.#assertHealthy();
    const result = parseGuildSnapshot(
      await this.request<unknown>('guild.get', { guildId }),
      this.id,
    );
    this.#guilds.add(guildId);
    this.#knownGuildSnapshots.set(guildId, result);
    return result;
  }

  async destroyGuild(guildId: string): Promise<void> {
    let deferred = false;
    try {
      if (this.#status === 'healthy' && this.#guilds.has(guildId)) {
        await this.request('guild.destroy', { guildId });
      } else if (
        this.#guilds.has(guildId) &&
        this.#sessionId &&
        this.#status !== 'session_lost' &&
        !this.#closed
      ) {
        this.#pendingDestroyGuilds.add(guildId);
        deferred = true;
      }
    } catch (error) {
      if (
        error instanceof NodeUnavailableError &&
        this.#guilds.has(guildId) &&
        this.#sessionId &&
        !this.#closed
      ) {
        this.#pendingDestroyGuilds.add(guildId);
        deferred = true;
      } else if (!(error instanceof RemediaRpcError && error.code === 'unknown_session')) {
        throw error;
      }
    } finally {
      this.#guilds.delete(guildId);
      this.#lostGuilds.delete(guildId);
      if (!deferred) {
        this.#pendingDestroyGuilds.delete(guildId);
        this.#pendingVoiceDisconnects.delete(guildId);
      }
      this.#knownGuildSnapshots.delete(guildId);
      this.#backends.delete(guildId);
      this.#clearTerminalForGuild(guildId);
      await this.refreshStatistics().catch(() => undefined);
    }
  }

  async connectVoice(
    guildId: string,
    channelId: string,
    credentials: { sessionId: string; token: string; endpoint: string },
    transportGeneration?: number,
  ): Promise<void> {
    this.#assertHealthy();
    await this.request(
      'voice.connect',
      {
        guildId,
        channelId,
        ...credentials,
        ...(transportGeneration === undefined ? {} : { transportGeneration }),
      },
      { timeoutMs: Math.max(this.#requestTimeoutMs, VOICE_CONNECT_RPC_TIMEOUT_MS) },
    );
  }

  async suspendVoice(guildId: string, transportGeneration?: number): Promise<void> {
    this.#assertHealthy();
    await this.request('voice.suspend', {
      guildId,
      ...(transportGeneration === undefined ? {} : { transportGeneration }),
    });
  }

  async disconnectVoice(guildId: string, transportGeneration?: number): Promise<void> {
    if (this.#status !== 'healthy') {
      if (this.#sessionId && this.#status !== 'session_lost' && !this.#closed) {
        this.#pendingVoiceDisconnects.add(guildId);
      }
      return;
    }
    try {
      await this.request('voice.disconnect', {
        guildId,
        ...(transportGeneration === undefined ? {} : { transportGeneration }),
      });
      this.#pendingVoiceDisconnects.delete(guildId);
    } catch (error) {
      if (error instanceof NodeUnavailableError && this.#sessionId && !this.#closed) {
        this.#pendingVoiceDisconnects.add(guildId);
        return;
      }
      if (!(error instanceof RemediaRpcError && error.code === 'unknown_session')) throw error;
    }
  }

  async failVoice(guildId: string, transportGeneration: number): Promise<void> {
    this.#assertHealthy();
    await this.request('voice.fail', { guildId, transportGeneration });
  }

  deferVoiceDisconnect(guildId: string): void {
    if (this.#sessionId && !this.#closed && this.#status !== 'session_lost') {
      this.#pendingVoiceDisconnects.add(guildId);
    }
  }

  async voiceState(guildId: string): Promise<{ state: string; failed: boolean }> {
    this.#assertHealthy();
    return this.request('voice.state', { guildId });
  }

  /**
   * Inspect disposable media without assigning a guild or creating playback.
   * @param source - Encoded media supported by this backend.
   * @param options - Cancellation and total deadline, defaulting to 15000 ms.
   * @returns Available stream metadata; rejects unavailable nodes, invalid inputs, timeout, or cancellation.
   */
  async probe(
    source: MediaSource,
    options: import('./types.js').ProbeOptions = {},
  ): Promise<AudioStreamInfo> {
    this.#assertHealthy();
    if ('buffer' in source || 'stream' in source || isOperationSource(source))
      throw new UnsupportedMediaSourceError(
        'remote probes support only server-accessible URLs and files; plugin operation sources are single-use and cannot be probed',
      );
    const timeoutMs = options.timeoutMs ?? 15000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0xffffffff)
      throw new RangeError('invalid probe timeoutMs');
    const remote =
      'url' in source
        ? { type: 'url', url: source.url, ...(source.headers ? { headers: source.headers } : {}) }
        : { type: 'file', path: source.file };
    return toStreamInfo(
      await this.#rpc!.request<Record<string, unknown>>(
        'media.probe',
        { source: remote, timeoutMs },
        { ...options, timeoutMs: timeoutMs + 1000 },
      ),
      this.id,
    );
  }

  /**
   * List the plugin hosts configured on this node and the operations clients may invoke.
   * @param options - Whether to request fresh manifests, plus cancellation and a client deadline.
   * @returns Host descriptors in the server's deterministic order.
   * @throws {PluginOperationsUnsupportedError} If the node does not forward plugin operations.
   */
  async listPluginHosts(
    options: { refresh?: boolean; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<readonly PluginHostDescriptor[]> {
    this.#assertHealthy();
    this.#assertForwarding();

    return parsePluginHosts(
      await this.#rpc!.request<unknown>(
        'plugin.list',
        options.refresh ? { refresh: true } : {},
        requestOptions(options),
      ),
      this.id,
    );
  }

  /**
   * Run one allowlisted operation on one configured host through this node.
   * @param request - Host, plugin, operation and opaque JSON input.
   * @param options - Cancellation and a client deadline.
   * @returns The host's handled result or its unhandled outcome, tagged with this node's ID.
   * @throws {PluginOperationsUnsupportedError} If the node does not forward plugin operations.
   */
  async executePluginOperation(
    request: { hostId: string; pluginId: string; operation: string; input: JsonValue },
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<PluginExecuteResult> {
    this.#assertHealthy();
    this.#assertForwarding();

    const outcome = await this.#rpc!.request<unknown>(
      'plugin.execute',
      { ...request },
      requestOptions(options),
    );
    const origin = {
      nodeId: this.id,
      hostId: request.hostId,
      pluginId: request.pluginId,
      operation: request.operation,
    };

    if (!isRecord(outcome) || typeof outcome.handled !== 'boolean')
      throw new ProtocolError(this.id, 'plugin.execute response is malformed');
    if (!outcome.handled) return { ...origin, handled: false };
    if (!Object.hasOwn(outcome, 'result'))
      throw new ProtocolError(this.id, 'plugin.execute response omitted its result');

    return { ...origin, handled: true, result: outcome.result as JsonValue };
  }

  #assertForwarding(): void {
    const operations = this.#capabilities?.pluginOperations;

    if (operations?.forwarding) return;
    throw new PluginOperationsUnsupportedError(
      this.id,
      operations?.available
        ? 'the server does not implement generic plugin forwarding; upgrade remedia-server'
        : 'no plugin hosts are configured, or the server predates plugin forwarding',
    );
  }

  async play(
    guildId: string,
    source: RemoteWireSource,
  ): Promise<{ info: AudioStreamInfo; generation: number }> {
    this.#assertHealthy();
    const result = await this.request<Record<string, unknown>>('player.play', { guildId, source });
    if (!Number.isSafeInteger(result.generation) || (result.generation as number) < 1) {
      throw new ProtocolError(this.id, 'player.play response omitted its playback generation');
    }
    return { info: toStreamInfo(result, this.id), generation: result.generation as number };
  }

  async control(
    guildId: string,
    command: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    this.#assertHealthy();
    return this.request(command, { guildId, ...params });
  }

  async playerState(guildId: string): Promise<PlaybackSnapshot> {
    this.#assertHealthy();
    const snapshot = await this.request<Record<string, unknown>>('player.state', { guildId });
    return parsePlaybackSnapshot(snapshot, this.id);
  }

  async guildSnapshot(guildId: string): Promise<GuildSnapshot> {
    return this.getGuild(guildId);
  }

  async refreshStatistics(): Promise<void> {
    if (this.#status !== 'healthy') return;
    const stats = await this.request<NodeStatsResult>('node.stats', {});
    this.#statistics = toNodeStatistics(stats, this.id);
  }

  async refreshGuilds(): Promise<void> {
    this.#assertHealthy();
    const snapshots = new Map(
      parseGuildList(await this.request<unknown>('guild.list', {}), this.id).map((guild) => [
        guild.guildId,
        guild,
      ]),
    );
    for (const guildId of [...this.#guilds]) {
      if (!snapshots.has(guildId)) {
        this.#guilds.delete(guildId);
        this.#knownGuildSnapshots.delete(guildId);
        this.#lostGuilds.add(guildId);
        this.emit(RemoteNodeEvent.guildLost, { guildId });
      } else {
        const guild = await this.getGuild(guildId);
        const playback = parsePlaybackSnapshot(guild.playback, this.id);
        this.#observeSnapshot(guildId, playback);
      }
    }
  }

  async waitForCompletion(guildId: string, generation: number): Promise<PlaybackCompletion> {
    const key = completionKey(guildId, generation);
    const known = this.#terminal.get(key);
    if (known) return known;
    if (this.#closed || this.#status === 'session_lost') {
      return Promise.reject(
        new SessionLostError(this.id, [guildId], 'the owning client session is unavailable'),
      );
    }
    let resolveWaiter!: (completion: PlaybackCompletion) => void;
    let rejectWaiter!: (error: Error) => void;
    const wait = new Promise<PlaybackCompletion>((resolve, reject) => {
      resolveWaiter = resolve;
      rejectWaiter = reject;
    });
    const waiter: PlaybackWaiter = {
      guildId,
      generation,
      resolve: resolveWaiter,
      reject: rejectWaiter,
    };
    this.#waiters.add(waiter);
    try {
      if (this.#status === 'healthy') {
        const snapshot = await this.playerState(guildId);
        const terminal = completionFromSnapshot(snapshot, generation);
        if (terminal) this.#finishWaiter(waiter, terminal);
        else if (snapshot.generation > generation)
          this.#finishWaiter(waiter, { generation, state: 'stopped' });
      }
      return await wait;
    } catch (error) {
      if (error instanceof NodeUnavailableError && !this.#closed) return await wait;
      this.#waiters.delete(waiter);
      throw error;
    }
  }

  request<Result>(
    command: string,
    params: Record<string, unknown> = {},
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Result> {
    this.#assertHealthy();
    return this.#rpc!.request<Result>(command, params, options);
  }

  async #connect(): Promise<void> {
    if (this.#closed || this.#connecting) return;
    this.#connecting = true;
    this.#setStatus('connecting', null);
    let socket: WebSocket | undefined;
    let didResume = false;
    try {
      socket = await openSocket(
        this.id,
        this.#endpoint.url,
        this.#endpoint.authorization,
        this.#botUserId,
        this.#requestTimeoutMs,
        (openingSocket) => {
          this.#openingSocket = openingSocket;
        },
      );
      this.#openingSocket = undefined;
      if (this.#closed) {
        socket.close(1000, 'client shutdown');
        return;
      }
      const rpc = new RpcClient(socket, {
        nodeId: this.id,
        timeoutMs: this.#requestTimeoutMs,
        maxPending: this.#maxPendingRequests,
        onEvent: (event) => this.#handleEvent(event),
        onMalformed: (error) => this.#setLastError(error.message),
      });
      this.#socket = socket;
      this.#rpc = rpc;
      socket.on('pong', () => {
        this.#lastPongAt = Date.now();
      });
      socket.once('close', (code, reason) => this.#socketClosed(socket!, code, reason.toString()));

      const protocol = await rpc.request<{ version: number }>('node.protocol_version', {});
      if (this.#closed) return;
      if (protocol.version !== PROTOCOL_VERSION) {
        throw new ProtocolError(this.id, `server protocol ${protocol.version} is unsupported`);
      }
      const info = await rpc.request<NodeInfo>('node.info', {});
      if (this.#closed) return;
      this.#verifyNodeInfo(info);
      this.#protocolVersion = info.protocolVersion;
      this.#capabilities = parseNodeCapabilities(info.capabilities);
      this.#serverNodeId = info.nodeId;
      this.#version = info.version;

      const health = await rpc.request<NodeHealthResult>('node.health', {});
      if (this.#closed) return;
      if (health.status !== 'ok') {
        throw new NodeUnavailableError(this.id, `reported health state ${String(health.status)}`);
      }

      if (this.#sessionId && this.#resumeCredential) {
        if (this.#expectedServerNodeId && this.#expectedServerNodeId !== info.nodeId) {
          await this.#loseSession(
            `server node identity changed from ${this.#expectedServerNodeId} to ${info.nodeId}`,
          );
          this.#expectedServerNodeId = info.nodeId;
        } else {
          didResume = await this.#resumeSession(rpc);
          if (this.#closed) return;
          if (!didResume) await this.#loseSession('session resumption expired or was rejected');
        }
      }
      this.#expectedServerNodeId ??= info.nodeId;

      if (!this.#sessionId) await this.#createSession(rpc);
      if (this.#closed) return;
      this.#status = 'healthy';
      this.#lastError = null;
      await this.#flushPendingCleanup(rpc);
      if (this.#closed) return;
      await this.refreshStatistics();
      if (this.#closed) return;
      await this.#reconcileAfterConnect(didResume);
      if (this.#closed) return;
      this.#startHeartbeat(socket);
      if (didResume) {
        this.emit(RemoteNodeEvent.resumed, {
          snapshot: this.snapshot,
          guildIds: [...this.#guilds],
        });
      }
      this.emit(RemoteNodeEvent.status, { snapshot: this.snapshot, error: null });
    } catch (error) {
      this.#rpc?.fail(asError(error));
      if (socket && socket.readyState !== WebSocket.CLOSED) socket.close(1011, 'connection failed');
      if (this.#socket === socket) this.#socket = undefined;
      if (this.#openingSocket === socket) this.#openingSocket = undefined;
      if (this.#rpc) this.#rpc = undefined;
      throw error;
    } finally {
      this.#connecting = false;
    }
  }

  #runConnect(): Promise<void> {
    if (this.#connectWork) return this.#connectWork;
    const work = this.#connect();
    this.#connectWork = work;
    void work
      .finally(() => {
        if (this.#connectWork === work) this.#connectWork = undefined;
      })
      .catch(() => undefined);
    return work;
  }

  #expectedServerNodeId: string | null = null;

  async #flushPendingCleanup(rpc: RpcClient): Promise<void> {
    for (const guildId of [...this.#pendingDestroyGuilds]) {
      this.#guilds.delete(guildId);
      this.#knownGuildSnapshots.delete(guildId);
      this.#lostGuilds.delete(guildId);
      try {
        await rpc.request('guild.destroy', { guildId });
      } catch (error) {
        if (!(error instanceof RemediaRpcError && error.code === 'unknown_session')) throw error;
      }
      this.#pendingDestroyGuilds.delete(guildId);
      this.#pendingVoiceDisconnects.delete(guildId);
    }
    for (const guildId of [...this.#pendingVoiceDisconnects]) {
      try {
        await rpc.request('voice.disconnect', { guildId });
      } catch (error) {
        if (!(error instanceof RemediaRpcError && error.code === 'unknown_session')) throw error;
      }
      this.#pendingVoiceDisconnects.delete(guildId);
    }
  }

  async #createSession(rpc: RpcClient): Promise<void> {
    const created = await rpc.request<{
      sessionId: string;
      resumeCredential: string;
      botUserId: string;
    }>('client.create', {});
    if (!created.sessionId || !created.resumeCredential || !isSnowflake(created.botUserId)) {
      throw new ProtocolError(this.id, 'client.create returned malformed session identity');
    }
    if (created.botUserId !== this.#botUserId) {
      throw new ProtocolError(this.id, 'client.create returned a different handshake bot identity');
    }
    this.#sessionId = created.sessionId;
    this.#resumeCredential = created.resumeCredential;
  }

  async #resumeSession(rpc: RpcClient): Promise<boolean> {
    for (let attempt = 0; attempt < RESUME_ATTEMPTS; attempt += 1) {
      try {
        const resumed = await rpc.request<unknown>('client.resume', {
          sessionId: this.#sessionId,
          resumeCredential: this.#resumeCredential,
        });
        if (
          !isRecord(resumed) ||
          typeof resumed.sessionId !== 'string' ||
          typeof resumed.resumeCredential !== 'string' ||
          !resumed.resumeCredential ||
          !isRecord(resumed.snapshot) ||
          !isSnowflake(resumed.snapshot.botUserId) ||
          !Array.isArray(resumed.snapshot.guilds)
        ) {
          throw new ProtocolError(this.id, 'client.resume returned an invalid session snapshot');
        }
        if (resumed.sessionId !== this.#sessionId) {
          throw new ProtocolError(this.id, 'client.resume returned a different session identity');
        }
        if (resumed.snapshot.botUserId !== this.#botUserId) return false;
        const guilds = resumed.snapshot.guilds.map((guild) => parseGuildSnapshot(guild, this.id));
        this.#resumeCredential = resumed.resumeCredential;
        const resumedGuilds = new Set(guilds.map((guild) => guild.guildId));
        for (const guildId of [...this.#guilds]) {
          if (!resumedGuilds.has(guildId)) {
            this.#lostGuilds.add(guildId);
            this.emit(RemoteNodeEvent.guildLost, { guildId });
          }
        }
        this.#guilds.clear();
        for (const guild of guilds) {
          this.#guilds.add(guild.guildId);
          this.#knownGuildSnapshots.set(guild.guildId, guild);
        }
        return true;
      } catch (error) {
        if (
          !(error instanceof RemediaRpcError) ||
          (error.code !== 'unknown_session' && error.code !== 'invalid_state')
        )
          throw error;
        if (attempt + 1 < RESUME_ATTEMPTS) await delay(200 * (attempt + 1));
        else if (error.code === 'invalid_state') {
          throw new NodeUnavailableError(
            this.id,
            'the previous WebSocket is still attached; resumption will retry',
          );
        }
      }
    }
    return false;
  }

  async #loseSession(reason: string): Promise<void> {
    const guildIds = [...this.#guilds];
    for (const guildId of guildIds) this.#lostGuilds.add(guildId);
    this.#guilds.clear();
    this.#knownGuildSnapshots.clear();
    this.#pendingDestroyGuilds.clear();
    this.#pendingVoiceDisconnects.clear();
    this.#sessionId = undefined;
    this.#resumeCredential = undefined;
    this.#lastSequence = 0;
    this.#rejectWaiters(new SessionLostError(this.id, guildIds, reason));
    for (const backend of this.#backends.values()) backend.markSessionLost(reason);
    this.#status = 'session_lost';
    this.#lastError = reason;
    this.emit(RemoteNodeEvent.sessionLost, { snapshot: this.snapshot, guildIds, reason });
  }

  async #reconcileAfterConnect(resumed: boolean): Promise<void> {
    if (!this.#sessionId) return;
    if (resumed) {
      const returned = new Map(
        parseGuildList(await this.#rpc!.request<unknown>('guild.list', {}), this.id).map((item) => [
          item.guildId,
          item,
        ]),
      );
      for (const guildId of [...this.#guilds]) {
        if (!returned.has(guildId)) {
          this.#guilds.delete(guildId);
          this.#knownGuildSnapshots.delete(guildId);
          this.#lostGuilds.add(guildId);
          this.emit(RemoteNodeEvent.guildLost, { guildId });
          continue;
        }
        const guild = parseGuildSnapshot(
          await this.#rpc!.request<unknown>('guild.get', { guildId }),
          this.id,
        );
        const state = await this.#rpc!.request<Record<string, unknown>>('player.state', {
          guildId,
        });
        guild.playback = state;
        this.#knownGuildSnapshots.set(guildId, guild);
        this.#observeSnapshot(guildId, parsePlaybackSnapshot(state, this.id));
        this.#backends.get(guildId)?.applySnapshot(guild);
      }
    }
  }

  #handleEvent(event: RpcLifecycleEvent): void {
    if (event.sessionId !== this.#sessionId) return;
    if (this.#lastSequence && event.sequence > this.#lastSequence + 1) {
      void this.#reconcile().catch((error: unknown) => this.#setLastError(asError(error).message));
    }
    if (event.sequence <= this.#lastSequence) return;
    this.#lastSequence = event.sequence;
    const lifecycle: ServerLifecycleEvent = {
      nodeId: this.id,
      event: event.event,
      sessionId: event.sessionId,
      sequence: event.sequence,
      data: event.data,
    };
    this.emit(RemoteNodeEvent.lifecycle, lifecycle);
    if (event.event === 'client.events_lost') {
      const count = asNonnegativeInteger(event.data.count) ?? 0;
      this.#setLastError(`${count} server lifecycle events were lost`);
      void this.#reconcile().catch((error: unknown) => this.#setLastError(asError(error).message));
      return;
    }
    const guildId = typeof event.data.guildId === 'string' ? event.data.guildId : undefined;
    const generation = asNonnegativeInteger(event.data.generation);
    if (!guildId || generation === undefined) return;
    if (
      event.event === RemoteProtocolEvents.playerCompleted ||
      event.event === RemoteProtocolEvents.playerFailed ||
      event.event === RemoteProtocolEvents.playerStopped
    ) {
      const state = event.event.slice('player.'.length) as 'completed' | 'failed' | 'stopped';
      this.#recordTerminal({ guildId, generation, state });
      this.#backends.get(guildId)?.applyTerminalEvent(event.event, generation, event.data);
    } else if (
      event.event === RemoteProtocolEvents.playerStarted &&
      !isRecord(event.data.transition)
    ) {
      for (const waiter of this.#waiters) {
        if (waiter.guildId === guildId && waiter.generation < generation) {
          this.#finishWaiter(waiter, { generation: waiter.generation, state: 'stopped' });
        }
      }
    }
  }

  async #reconcile(): Promise<void> {
    if (this.#status !== 'healthy' || !this.#sessionId) return;
    const current = new Map(
      parseGuildList(await this.#rpc!.request<unknown>('guild.list', {}), this.id).map((guild) => [
        guild.guildId,
        guild,
      ]),
    );
    for (const guildId of [...this.#guilds]) {
      if (!current.has(guildId)) {
        this.#guilds.delete(guildId);
        this.#lostGuilds.add(guildId);
        this.emit(RemoteNodeEvent.guildLost, { guildId });
        continue;
      }
      const guild = parseGuildSnapshot(
        await this.#rpc!.request<unknown>('guild.get', { guildId }),
        this.id,
      );
      const playback = await this.#rpc!.request<Record<string, unknown>>('player.state', {
        guildId,
      });
      guild.playback = playback;
      this.#knownGuildSnapshots.set(guildId, guild);
      this.#observeSnapshot(guildId, parsePlaybackSnapshot(playback, this.id));
      this.#backends.get(guildId)?.applySnapshot(guild);
    }
  }

  #observeSnapshot(guildId: string, snapshot: PlaybackSnapshot): void {
    for (const state of ['completed', 'failed', 'stopped'] as const) {
      if (snapshot.state === state)
        this.#recordTerminal({ guildId, generation: snapshot.generation, state });
    }
    for (const waiter of this.#waiters) {
      const terminal = completionFromSnapshot(snapshot, waiter.generation);
      if (terminal) this.#finishWaiter(waiter, terminal);
      else if (snapshot.generation > waiter.generation) {
        this.#finishWaiter(waiter, { generation: waiter.generation, state: 'stopped' });
      }
    }
  }

  #recordTerminal(completion: PlaybackCompletion & { guildId: string }): void {
    const { guildId, ...terminal } = completion;
    const key = completionKey(guildId, terminal.generation);
    this.#terminal.delete(key);
    this.#terminal.set(key, terminal);
    while (this.#terminal.size > MAX_TERMINAL_EVENTS) {
      const oldest = this.#terminal.keys().next().value;
      if (oldest === undefined) break;
      this.#terminal.delete(oldest);
    }
    for (const waiter of this.#waiters) {
      if (waiter.guildId === guildId && waiter.generation === terminal.generation) {
        this.#finishWaiter(waiter, terminal);
      }
    }
  }

  #clearTerminalForGuild(guildId: string): void {
    const prefix = `${guildId}:`;
    for (const key of this.#terminal.keys()) {
      if (key.startsWith(prefix)) this.#terminal.delete(key);
    }
  }

  #finishWaiter(waiter: PlaybackWaiter, completion: PlaybackCompletion): void {
    if (!this.#waiters.delete(waiter)) return;
    waiter.resolve(completion);
  }

  #rejectWaiters(error: Error): void {
    for (const waiter of this.#waiters) waiter.reject(error);
    this.#waiters.clear();
  }

  #verifyNodeInfo(info: NodeInfo): void {
    if (
      !info ||
      typeof info.nodeId !== 'string' ||
      typeof info.version !== 'string' ||
      !Number.isSafeInteger(info.protocolVersion)
    ) {
      throw new ProtocolError(this.id, 'node.info response is malformed');
    }
    if (info.protocolVersion !== PROTOCOL_VERSION) {
      throw new ProtocolError(this.id, `server protocol ${info.protocolVersion} is unsupported`);
    }
  }

  #socketClosed(socket: WebSocket, code: number, reason: string): void {
    if (this.#socket !== socket || this.#closed) return;
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    this.#socket = undefined;
    this.#rpc?.fail(new NodeUnavailableError(this.id, 'connection was lost'));
    this.#rpc = undefined;
    const error =
      code === 1000 ? null : new NodeUnavailableError(this.id, reason || 'connection was lost');
    this.#setStatus('disconnected', error);
    this.#scheduleReconnect();
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#reconnectTask) return;
    this.#reconnectTask = (async () => {
      let attempt = 0;
      while (!this.#closed && this.#status !== 'healthy') {
        const backoff = Math.min(10_000, 500 * 2 ** Math.min(attempt, 5));
        await delay(backoff * (0.75 + Math.random() * 0.5));
        if (this.#closed) break;
        try {
          await this.#runConnect();
          if (this.status === 'healthy') break;
        } catch (error) {
          if (this.#closed) break;
          this.#setStatus('disconnected', asError(error));
          if (!isRetryableConnectionError(error)) break;
        }
        attempt += 1;
      }
      this.#reconnectTask = undefined;
    })();
  }

  #startHeartbeat(socket: WebSocket): void {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#lastPongAt = Date.now();
    this.#heartbeat = setInterval(() => {
      if (this.#closed || socket !== this.#socket || socket.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.#lastPongAt > HEARTBEAT_INTERVAL_MS + HEARTBEAT_TIMEOUT_MS) {
        socket.terminate();
        return;
      }
      socket.ping();
    }, HEARTBEAT_INTERVAL_MS);
  }

  #setStatus(status: NodeStatus, error: Error | null): void {
    if (this.#status === status && (error?.message ?? null) === this.#lastError) return;
    this.#status = status;
    this.#lastError = error?.message ?? null;
    this.emit(RemoteNodeEvent.status, { snapshot: this.snapshot, error });
  }

  #setLastError(message: string): void {
    this.#lastError = message;
  }

  #assertHealthy(): void {
    if (this.#status !== 'healthy' || !this.#rpc) throw new NodeUnavailableError(this.id);
  }
}

class RemoteGuildBackend extends RemediaEventEmitter<GuildBackendEvents> implements GuildBackend {
  readonly nodeType = 'remote' as const;
  readonly #node: RemoteNodeAdapter;
  readonly #options: DiscordSessionOptions;
  readonly #onDispose: () => void;
  readonly #lifecycleListener: (event: ServerLifecycleEvent) => void;
  readonly #statusListener: (event: { snapshot: NodeSnapshot; error: Error | null }) => void;
  #snapshot = emptyPlaybackSnapshot();
  readonly #playbackClock = new PlaybackClock();
  #outgoingSnapshot: PlaybackSnapshot | undefined;
  #connectionState: VoiceConnectionState = 'disconnected';
  #connectionError: string | null = null;
  #guildCreated = false;
  #disposed = false;
  #lost = false;
  #sessionId = 'pending';
  #hasSnapshot = false;
  #voiceFailureEmitted = false;
  #voiceTransportGeneration = 0;
  #voiceSuspension: Promise<void> = Promise.resolve();
  readonly #startedGenerations = new Set<number>();
  readonly #terminalGenerations = new Set<number>();

  constructor(node: RemoteNodeAdapter, options: DiscordSessionOptions, onDispose: () => void) {
    super();
    this.#node = node;
    this.#options = options;
    this.#onDispose = onDispose;
    this.#lifecycleListener = (event) => this.#handleEvent(event);
    this.#statusListener = ({ snapshot }) => {
      if (snapshot.status === 'disconnected') {
        this.#playbackClock.suspend();
        if (this.#connectionState === 'connected') this.#connectionState = 'reconnecting';
      }
    };
    node.on(RemoteNodeEvent.lifecycle, this.#lifecycleListener);
    node.on(RemoteNodeEvent.status, this.#statusListener);
  }

  get nodeId(): string {
    return this.#node.id;
  }
  get state(): PlaybackState {
    return this.#lost ? 'failed' : this.#snapshot.state;
  }
  get position(): PlaybackPosition {
    return this.#snapshot.position;
  }
  getPlaybackTime(): number {
    return this.#playbackClock.getPlaybackTime();
  }
  getMediaTime(): number | null {
    return this.#playbackClock.getMediaTime();
  }
  getPlaybackRate(): number | null {
    return this.#playbackClock.getPlaybackRate();
  }
  get durationMs(): number | null {
    return this.#snapshot.durationMs;
  }
  get error(): string | null {
    return this.#snapshot.lastError?.message ?? this.#connectionError;
  }
  get volume(): number {
    return this.#snapshot.volume;
  }
  get filterGraph(): string | null {
    return this.#snapshot.filterGraph;
  }
  get connectionState(): VoiceConnectionState {
    return this.#lost ? 'failed' : this.#connectionState;
  }
  get snapshot(): PlaybackSnapshot {
    return this.#snapshot;
  }

  async connect(): Promise<void> {
    throw new Error('remote Discord sessions require fresh Gateway voice credentials');
  }

  validateIdentity(userId: string): void {
    const handshakeBotUserId = this.#node.authenticatedBotUserId;
    if (handshakeBotUserId !== userId) {
      throw new DiscordBotMismatchError(this.#node.id, userId, handshakeBotUserId);
    }
  }

  async connectWithCredentials(
    credentials: {
      channelId?: string;
      sessionId: string;
      token: string;
      endpoint: string;
    },
    transportGeneration?: number,
  ): Promise<void> {
    this.#assertOpen();
    this.validateIdentity(this.#options.userId);
    const generation = this.#claimVoiceGeneration(transportGeneration);
    const replacingTransport = this.#guildCreated;
    if (!this.#guildCreated) {
      const configuredFilter = this.#snapshot.filterGraph;
      const configuredVolume = this.#snapshot.volume;
      if (this.#options.crossfade && !this.#node.snapshot.capabilities?.crossfade.available) {
        throw new Error(
          `node ${this.#node.id} does not support crossfading; disable the option or use a capable node`,
        );
      }
      const requestedCurve = this.#options.crossfade ? this.#options.crossfade.curve : undefined;
      if (
        requestedCurve !== undefined &&
        !this.#node.snapshot.capabilities?.crossfade.curves.includes(requestedCurve)
      ) {
        throw new Error(
          `node ${this.#node.id} does not support the ${requestedCurve} crossfade curve; use equalPower or a newer node`,
        );
      }
      if (
        this.#options.enableFallbackSeeking &&
        !this.#node.snapshot.capabilities?.fallbackSeeking.available
      ) {
        throw new Error(
          `node ${this.#node.id} does not support fallback seeking; disable the option or use a newer node`,
        );
      }
      const guild = await this.#node.createGuild(
        this.#options.guildId,
        this.#options.crossfade,
        this.#options.enableFallbackSeeking,
      );
      this.#guildCreated = true;
      this.#sessionId = guild.guildSessionId;
      this.#snapshot = parsePlaybackSnapshot(guild.playback, this.#node.id);
      this.#playbackClock.reconcile(this.#snapshot);
      this.#hasSnapshot = true;
      this.#snapshot = {
        ...this.#snapshot,
        filterGraph: configuredFilter,
        volume: configuredVolume,
      };
      this.#playbackClock.setFilterGraph(this.#snapshot.filterGraph);
      if (this.#snapshot.filterGraph !== null) {
        await this.#node.control(this.#options.guildId, 'player.filter.set', {
          graph: this.#snapshot.filterGraph,
        });
      }
      if (this.#snapshot.volume !== 1) {
        await this.#node.control(this.#options.guildId, 'player.volume.set', {
          gain: this.#snapshot.volume,
        });
      }
    }
    this.#assertCurrentVoiceGeneration(generation);
    this.#setVoiceState(replacingTransport ? 'reconnecting' : 'negotiating_dave');
    try {
      await this.#voiceSuspension;
      this.#assertCurrentVoiceGeneration(generation);
      await this.#node.connectVoice(
        this.#options.guildId,
        credentials.channelId ?? this.#options.channelId,
        credentials,
        generation,
      );
      this.#assertCurrentVoiceGeneration(generation);
      this.#voiceFailureEmitted = false;
      this.#setVoiceState('connected');
      this.#connectionError = null;
      await this.refresh();
    } catch (error) {
      this.#connectionError = asError(error).message;
      this.#setVoiceState(replacingTransport ? 'reconnecting' : 'failed');
      if (!replacingTransport) this.#emitVoiceFailure(asError(error));
      throw error;
    }
  }

  suspendVoiceRecovery(transportGeneration?: number): Promise<void> {
    if (this.#disposed || this.#lost) return Promise.resolve();
    const generation = this.#claimVoiceGeneration(transportGeneration);
    if (!this.#guildCreated) return Promise.resolve();
    const suspend = () => this.#node.suspendVoice(this.#options.guildId, generation);
    const result = this.#voiceSuspension.then(suspend, suspend);
    this.#voiceSuspension = result.catch(() => undefined);
    return result;
  }

  async failVoiceRecovery(transportGeneration?: number): Promise<void> {
    if (this.#disposed || !this.#guildCreated || this.#lost) return;
    const generation = this.#claimVoiceGeneration(transportGeneration);
    if (this.#node.status === 'healthy') {
      await this.#node.failVoice(this.#options.guildId, generation);
    }
    this.#assertCurrentVoiceGeneration(generation);
    this.#connectionError = 'Discord voice transport recovery failed';
    this.#setVoiceState('failed');
    this.#emitVoiceFailure(new Error(this.#connectionError));
  }

  async disconnect(transportGeneration?: number): Promise<void> {
    if (this.#disposed) return;
    const generation = this.#claimVoiceGeneration(transportGeneration);
    if (!this.#lost && this.#guildCreated) {
      if (this.#node.status === 'healthy')
        await this.#node.disconnectVoice(this.#options.guildId, generation);
      else this.#node.deferVoiceDisconnect(this.#options.guildId);
    }
    if (generation !== this.#voiceTransportGeneration) return;
    this.#setVoiceState('disconnected');
    if (this.#snapshot.state === 'playing' || this.#snapshot.state === 'paused') {
      this.#snapshot = { ...this.#snapshot, state: 'stopped' };
    }
  }

  #claimVoiceGeneration(requested: number | undefined): number {
    if (requested === undefined) {
      if (this.#voiceTransportGeneration >= Number.MAX_SAFE_INTEGER - 1) {
        throw new RangeError('Discord voice transport generation has been exhausted');
      }
      this.#voiceTransportGeneration += 1;
      return this.#voiceTransportGeneration;
    }
    if (!Number.isSafeInteger(requested) || requested <= 0) {
      throw new RangeError('transportGeneration must be a positive safe integer');
    }
    if (requested < this.#voiceTransportGeneration) {
      throw new Error('Discord voice operation was superseded by a newer transport generation');
    }
    this.#voiceTransportGeneration = requested;
    return requested;
  }

  #assertCurrentVoiceGeneration(generation: number): void {
    if (generation !== this.#voiceTransportGeneration) {
      throw new Error('Discord voice operation was superseded by a newer transport generation');
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#node.off(RemoteNodeEvent.lifecycle, this.#lifecycleListener);
    this.#node.off(RemoteNodeEvent.status, this.#statusListener);
    try {
      await this.#node.destroyGuild(this.#options.guildId);
    } finally {
      this.removeAllListeners();
      this.#onDispose();
    }
  }

  async play(source: MediaSource): Promise<{ info: AudioStreamInfo; generation: number }> {
    this.#assertGuildReady();
    const remoteSource = toRemoteSource(
      source,
      this.#node.snapshot.capabilities,
      this.#node.id,
      'play',
    );
    const result = await this.#node.play(this.#options.guildId, remoteSource);
    const terminalBeforeResponse =
      this.#snapshot.generation === result.generation &&
      (this.#snapshot.state === 'completed' ||
        this.#snapshot.state === 'failed' ||
        this.#snapshot.state === 'stopped');
    this.#snapshot = {
      ...this.#snapshot,
      state: terminalBeforeResponse ? this.#snapshot.state : 'playing',
      generation: result.generation,
      source: result.info,
      durationMs: result.info.durationMs,
      lastError: terminalBeforeResponse ? this.#snapshot.lastError : null,
    };
    if (!terminalBeforeResponse) this.#playbackClock.start(result.generation);
    return result;
  }

  async stageNext(
    source: MediaSource,
    options: import('./types.js').StageNextOptions<unknown>,
  ): Promise<import('./types.js').StageSnapshot> {
    this.#assertGuildReady();
    if (!this.#node.snapshot.capabilities?.crossfade.available || !this.#options.crossfade)
      throw new Error('crossfading is not enabled for this remote session');
    const remoteSource = toRemoteSource(
      source,
      this.#node.snapshot.capabilities,
      this.#node.id,
      'stage',
    );
    if (!options.entryId.trim() || !Number.isSafeInteger(options.queueRevision))
      throw new TypeError('invalid stage identity');
    const generation = options.expectedGeneration ?? this.#snapshot.generation;
    const data = await this.#node.control(this.#options.guildId, 'player.stage.next', {
      source: remoteSource,
      expectedGeneration: generation,
      entryId: options.entryId,
      queueRevision: options.queueRevision,
      sourceRevision: options.sourceRevision ?? 0,
      ...(options.expiresAtMs === undefined ? {} : { expiresAtMs: options.expiresAtMs }),
    });
    return parseStageSnapshot(data, this.#node.id);
  }

  async clearStage(): Promise<void> {
    this.#assertGuildReady();
    await this.#node.control(this.#options.guildId, 'player.stage.clear');
  }

  async stagedSource(): Promise<import('./types.js').StageSnapshot | null> {
    this.#assertGuildReady();
    const value = await this.#node.control(this.#options.guildId, 'player.stage.state');
    return value === null ? null : parseStageSnapshot(value, this.#node.id);
  }

  async pause(): Promise<void> {
    this.#assertGuildReady();
    await this.#node.control(this.#options.guildId, 'player.pause');
    this.#snapshot = { ...this.#snapshot, state: 'paused' };
    this.#playbackClock.transition('paused');
    await this.refresh().catch(() => undefined);
  }

  async resume(): Promise<void> {
    this.#assertGuildReady();
    await this.#node.control(this.#options.guildId, 'player.resume');
    this.#snapshot = { ...this.#snapshot, state: 'playing' };
    this.#playbackClock.transition('playing');
    await this.refresh().catch(() => undefined);
  }

  async seek(positionMs: number, options: SeekOptions = {}): Promise<void> {
    this.#assertGuildReady();
    // The signal and the request deadline both cancel the seek on the node (see `rpc.ts`), so a
    // seek the caller gave up on cannot apply later. One already being applied still completes
    // and announces itself with `player.seeked`.
    await this.#node.request(
      'player.seek',
      { guildId: this.#options.guildId, positionMs },
      options.signal ? { signal: options.signal } : {},
    );
    await this.refresh();
  }

  async stop(): Promise<void> {
    this.#assertGuildReady();
    await this.#node.control(this.#options.guildId, 'player.stop');
    this.#snapshot = { ...this.#snapshot, state: 'stopped' };
    this.#playbackClock.transition('stopped');
  }

  async wait(): Promise<PlaybackCompletion> {
    this.#assertOpen();
    if (!this.#guildCreated) throw new Error('remote Discord session is not connected');
    return this.#node.waitForCompletion(this.#options.guildId, this.#snapshot.generation);
  }

  async setFilterGraph(graph: string | null): Promise<void> {
    this.#assertOpen();
    if (this.#guildCreated) {
      if (graph === null) await this.#node.control(this.#options.guildId, 'player.filter.clear');
      else await this.#node.control(this.#options.guildId, 'player.filter.set', { graph });
    }
    this.#snapshot = { ...this.#snapshot, filterGraph: graph };
    this.#playbackClock.setFilterGraph(graph);
  }

  async setVolume(gain: number): Promise<void> {
    this.#assertOpen();
    if (this.#guildCreated)
      await this.#node.control(this.#options.guildId, 'player.volume.set', { gain });
    this.#snapshot = { ...this.#snapshot, volume: gain };
  }

  async refresh(): Promise<PlaybackSnapshot> {
    this.#assertGuildReady();
    const guild = await this.#node.guildSnapshot(this.#options.guildId);
    this.#sessionId = guild.guildSessionId;
    this.#replaceSnapshot(parsePlaybackSnapshot(guild.playback, this.#node.id), true);
    this.#setVoiceState(normalizeVoiceState(guild.voiceState));
    this.#connectionError = null;
    return this.#snapshot;
  }

  /** @internal Update cached state from an authoritative reconnect snapshot. */
  applySnapshot(guild: GuildSnapshot): void {
    this.#guildCreated = true;
    this.#lost = false;
    this.#sessionId = guild.guildSessionId;
    this.#replaceSnapshot(parsePlaybackSnapshot(guild.playback, this.#node.id), true);
    this.#setVoiceState(normalizeVoiceState(guild.voiceState));
    this.#connectionError = null;
  }

  /** @internal Apply a generation-correlated terminal event, including events preceding RPC replies. */
  applyTerminalEvent(
    event: 'player.completed' | 'player.failed' | 'player.stopped',
    generation: number,
    data: Readonly<Record<string, unknown>>,
  ): void {
    if (generation < this.#snapshot.generation) {
      // A promoted track has already started when the outgoing generation
      // finishes. Forward its completion without replacing the active snapshot.
      if (
        event === 'player.completed' &&
        isRecord(data.continuation) &&
        data.continuation.type === 'promoted'
      ) {
        this.#emitTerminal('completed', generation, 'playing', data, false);
      }
      return;
    }
    const state = event.slice('player.'.length) as 'completed' | 'failed' | 'stopped';
    const code = typeof data.code === 'string' ? data.code : 'playback_failed';
    const previousState = this.#snapshot.state;
    this.#snapshot = {
      ...this.#snapshot,
      generation,
      state,
      lastError:
        state === 'failed'
          ? { code, message: 'Playback failed; see server diagnostics for details.' }
          : state === 'completed'
            ? null
            : this.#snapshot.lastError,
    };
    this.#playbackClock.transition(state);
    this.#emitTerminal(state, generation, previousState, data, false);
  }

  markSessionLost(reason: string): void {
    const previousState = this.#snapshot.state;
    const generation = this.#snapshot.generation;
    const playbackWasActive = isActiveState(previousState);
    this.#lost = true;
    this.#connectionError = reason;
    this.#snapshot = {
      ...this.#snapshot,
      state: 'failed',
      lastError: { code: 'unknown_session', message: 'The remote server session was lost.' },
    };
    this.#playbackClock.transition('failed');
    const error = new SessionLostError(this.#node.id, [this.#options.guildId], reason);
    this.#setVoiceState('failed');
    this.#emitVoiceFailure(error);
    if (playbackWasActive) {
      this.#emitTerminal('failed', generation, previousState, {}, true, error);
    }
  }

  #handleEvent(event: ServerLifecycleEvent): void {
    if (event.data.guildId !== this.#options.guildId) return;
    const eventGeneration = asNonnegativeInteger(event.data.generation);
    const isNewStart = event.event === RemoteProtocolEvents.playerStarted;
    if (
      eventGeneration !== undefined &&
      eventGeneration !== this.#snapshot.generation &&
      !isNewStart &&
      !(
        event.event === RemoteProtocolEvents.playerSeeked &&
        event.data.previousGeneration === this.#snapshot.generation
      ) &&
      !(
        event.event === RemoteProtocolEvents.playerTransitionCancelled &&
        event.data.failedGeneration === this.#snapshot.generation
      ) &&
      !(
        event.event === RemoteProtocolEvents.playerCompleted &&
        isRecord(event.data.continuation) &&
        event.data.continuation.type === 'promoted'
      )
    ) {
      return;
    }
    if (
      event.event === RemoteProtocolEvents.voiceStateChanged &&
      typeof event.data.state === 'string'
    ) {
      this.#setVoiceState(normalizeVoiceState(event.data.state));
    } else if (event.event === RemoteProtocolEvents.voiceFailed) {
      this.#setVoiceState('failed');
      this.#connectionError = 'Discord voice transport failed';
      const code = typeof event.data.code === 'string' ? event.data.code : 'transport_failed';
      this.#emitVoiceFailure(new Error(`Discord voice transport failed (${code})`));
    } else if (event.event === RemoteProtocolEvents.playerStarted) {
      const generation = asNonnegativeInteger(event.data.generation);
      if (generation !== undefined && generation >= this.#snapshot.generation) {
        const source = isRecord(event.data.source) ? event.data.source : undefined;
        if (isRecord(event.data.transition)) this.#outgoingSnapshot = this.#snapshot;
        this.#snapshot = {
          ...this.#snapshot,
          generation,
          state: 'playing',
          source: source ? toStreamInfo(source, this.#node.id) : this.#snapshot.source,
          durationMs: source ? nullableNumber(source.durationMs) : this.#snapshot.durationMs,
          lastError: null,
        };
        this.#hasSnapshot = true;
        this.#playbackClock.start(generation);
        if (source && !this.#startedGenerations.has(generation)) {
          this.#startedGenerations.add(generation);
          this.emit(PlaybackEvent.playbackStarted, {
            sessionId: this.#sessionId,
            guildId: this.#options.guildId,
            nodeId: this.#node.id,
            generation,
            state: 'playing',
            info: toStreamInfo(source, this.#node.id),
            ...(isRecord(event.data.transition) &&
            event.data.transition.type === 'crossfade' &&
            typeof event.data.transition.entryId === 'string' &&
            Number.isSafeInteger(event.data.transition.outgoingGeneration)
              ? {
                  transition: {
                    type: 'crossfade' as const,
                    entryId: event.data.transition.entryId,
                    outgoingGeneration: event.data.transition.outgoingGeneration as number,
                  },
                }
              : {}),
          });
        }
      }
    } else if (
      event.event === RemoteProtocolEvents.playerCompleted ||
      event.event === RemoteProtocolEvents.playerFailed ||
      event.event === RemoteProtocolEvents.playerStopped
    ) {
      const generation = asNonnegativeInteger(event.data.generation);
      if (generation === this.#snapshot.generation) {
        const state =
          event.event === RemoteProtocolEvents.playerCompleted
            ? 'completed'
            : event.event === RemoteProtocolEvents.playerFailed
              ? 'failed'
              : 'stopped';
        const previousState = this.#snapshot.state;
        this.#snapshot = {
          ...this.#snapshot,
          state,
          lastError:
            state === 'failed'
              ? {
                  code: typeof event.data.code === 'string' ? event.data.code : 'playback_failed',
                  message: 'Remote playback failed; see server diagnostics for details.',
                }
              : state === 'completed'
                ? null
                : this.#snapshot.lastError,
        };
        this.#playbackClock.transition(state);
        this.#emitTerminal(state, generation, previousState, event.data, false);
      }
    } else if (event.event === RemoteProtocolEvents.playerPrepareRequested) {
      const remainingMs = asNonnegativeInteger(event.data.remainingMs);
      if (remainingMs !== undefined) {
        this.emit(PlaybackEvent.prepareRequested, {
          ...this.#playbackIdentity(event.data),
          remainingMs,
          transitionInMs: asNonnegativeInteger(event.data.transitionInMs) ?? remainingMs,
        });
      }
    } else if (
      event.event === RemoteProtocolEvents.playerStageReady ||
      event.event === RemoteProtocolEvents.playerStageFailed ||
      event.event === RemoteProtocolEvents.playerStageInvalidated
    ) {
      const entryId = event.data.entryId;
      const queueRevision = asNonnegativeInteger(event.data.queueRevision);
      const sourceRevision = asNonnegativeInteger(event.data.sourceRevision);
      if (
        typeof entryId === 'string' &&
        queueRevision !== undefined &&
        sourceRevision !== undefined
      ) {
        const identity = {
          ...this.#playbackIdentity(event.data),
          entryId,
          queueRevision,
          sourceRevision,
        };
        if (event.event === RemoteProtocolEvents.playerStageReady)
          this.emit(PlaybackEvent.stageReady, identity);
        else if (event.event === RemoteProtocolEvents.playerStageFailed)
          this.emit(PlaybackEvent.stageFailed, {
            ...identity,
            reason: typeof event.data.reason === 'string' ? event.data.reason : 'staging failed',
          });
        else this.emit(PlaybackEvent.stageInvalidated, identity);
      }
    } else if (event.event === RemoteProtocolEvents.playerTransitionCancelled) {
      const failedGeneration = asNonnegativeInteger(event.data.failedGeneration);
      const entryId = event.data.entryId;
      if (failedGeneration !== undefined && typeof entryId === 'string' && this.#outgoingSnapshot) {
        this.#snapshot = this.#outgoingSnapshot;
        this.#outgoingSnapshot = undefined;
        this.#playbackClock.reconcile(this.#snapshot, true);
        this.emit(PlaybackEvent.transitionCancelled, {
          ...this.#playbackIdentity(event.data),
          failedGeneration,
          entryId,
        });
      }
    } else if (event.event === RemoteProtocolEvents.playerPaused) {
      const previousState = this.#snapshot.state;
      this.#snapshot = { ...this.#snapshot, state: 'paused' };
      this.#playbackClock.transition('paused');
      if (previousState !== 'paused') {
        this.emit(PlaybackEvent.playbackPaused, {
          ...this.#playbackIdentity(event.data),
          previousState,
          state: 'paused',
        });
      }
    } else if (event.event === RemoteProtocolEvents.playerResumed) {
      const previousState = this.#snapshot.state;
      this.#snapshot = { ...this.#snapshot, state: 'playing' };
      this.#playbackClock.transition('playing');
      if (previousState !== 'playing') {
        this.emit(PlaybackEvent.playbackResumed, {
          ...this.#playbackIdentity(event.data),
          previousState,
          state: 'playing',
        });
      }
    } else if (event.event === RemoteProtocolEvents.playerSeeked) {
      if (
        eventGeneration !== undefined &&
        event.data.previousGeneration === this.#snapshot.generation
      ) {
        this.#snapshot = { ...this.#snapshot, generation: eventGeneration };
        this.#startedGenerations.add(eventGeneration);
      }
      const positionMs = asNonnegativeInteger(event.data.positionMs);
      if (positionMs !== undefined) {
        // `positionMs` is where the audio continues from. A replacement source (`fallback`)
        // leaves the output timeline running, so only the source position moves; an ordinary
        // seek restarts both at the target.
        const fallback = event.data.fallback === true;
        if (fallback) this.#playbackClock.jump(positionMs, eventGeneration);
        else this.#playbackClock.seek(positionMs, eventGeneration);
        this.emit(PlaybackEvent.playbackSeeked, {
          ...this.#playbackIdentity(event.data),
          positionMs,
          requestedPositionMs: asNonnegativeInteger(event.data.requestedPositionMs) ?? positionMs,
          fallback,
          previousPositionMs: nullableNumber(event.data.previousPositionMs),
        });
      }
    } else if (event.event === RemoteProtocolEvents.playerFilterChanged) {
      const previousGraph = nullableString(event.data.previousGraph);
      const graph = nullableString(event.data.graph);
      this.#snapshot = { ...this.#snapshot, filterGraph: graph };
      if (previousGraph !== graph) {
        this.#playbackClock.setFilterGraph(graph);
        this.emit(PlaybackEvent.filterChanged, {
          ...this.#playbackIdentity(event.data),
          previousGraph,
          graph,
        });
      }
    } else if (
      event.event === RemoteProtocolEvents.playerVolumeChanged &&
      typeof (event.data.volume ?? event.data.gain) === 'number'
    ) {
      const volume = (event.data.volume ?? event.data.gain) as number;
      const previousVolume = this.#snapshot.volume;
      this.#snapshot = { ...this.#snapshot, volume };
      if (previousVolume !== volume) {
        this.emit(PlaybackEvent.volumeChanged, {
          ...this.#playbackIdentity(event.data),
          previousVolume: nullableNumber(event.data.previousVolume) ?? previousVolume,
          volume,
        });
      }
    }
  }

  #replaceSnapshot(snapshot: PlaybackSnapshot, reconcile: boolean): void {
    const previous = this.#snapshot;
    this.#snapshot = snapshot;
    this.#playbackClock.reconcile(snapshot);
    if (reconcile && this.#hasSnapshot && isTerminalState(snapshot.state)) {
      if (isActiveState(previous.state) || snapshot.generation > previous.generation) {
        this.#emitTerminal(snapshot.state, snapshot.generation, previous.state, {}, true);
      }
    }
    this.#hasSnapshot = true;
  }

  #emitTerminal(
    state: 'completed' | 'failed' | 'stopped',
    generation: number,
    previousState: PlaybackState,
    data: Readonly<Record<string, unknown>>,
    reconstructed: boolean,
    error?: Error,
  ): void {
    if (this.#terminalGenerations.has(generation)) return;
    this.#terminalGenerations.add(generation);
    while (this.#terminalGenerations.size > 16) {
      const oldest = this.#terminalGenerations.values().next().value;
      if (oldest === undefined) break;
      this.#terminalGenerations.delete(oldest);
    }
    const identity = this.#playbackIdentity(data, generation);
    const base = reconstructed ? { ...identity, reconstructed: true } : identity;
    if (state === 'completed') {
      this.emit(PlaybackEvent.playbackCompleted, {
        ...base,
        state,
        position: this.#snapshot.position,
        ...(isRecord(data.continuation) &&
        data.continuation.type === 'promoted' &&
        typeof data.continuation.entryId === 'string' &&
        Number.isSafeInteger(data.continuation.generation)
          ? {
              continuation: {
                type: 'promoted' as const,
                entryId: data.continuation.entryId,
                generation: data.continuation.generation as number,
              },
            }
          : {}),
      });
    } else if (state === 'stopped') {
      this.emit(PlaybackEvent.playbackStopped, {
        ...base,
        state,
        ...(typeof data.reason === 'string' ? { reason: data.reason } : {}),
      });
    } else {
      const failure =
        error ??
        new Error(
          typeof data.code === 'string'
            ? `Remote playback failed (${data.code})`
            : 'Remote playback failed; see server diagnostics for details.',
        );
      this.emit(PlaybackEvent.playbackFailed, { ...base, state, error: failure });
    }
    this.#startedGenerations.delete(generation);
    void previousState;
  }

  #playbackIdentity(data: Readonly<Record<string, unknown>>, forcedGeneration?: number) {
    const generation =
      forcedGeneration ?? asNonnegativeInteger(data.generation) ?? this.#snapshot.generation;
    return {
      sessionId: this.#sessionId,
      guildId: this.#options.guildId,
      nodeId: this.#node.id,
      generation,
    };
  }

  #setVoiceState(state: VoiceConnectionState): void {
    if (state === this.#connectionState) return;
    const previousState = this.#connectionState;
    this.#connectionState = state;
    if (state === 'reconnecting' || state === 'disconnected' || state === 'failed') {
      this.#playbackClock.suspend();
    }
    this.emit(VoiceEvent.voiceStateChanged, {
      sessionId: this.#sessionId,
      guildId: this.#options.guildId,
      nodeId: this.#node.id,
      previousState,
      state,
    });
  }

  #emitVoiceFailure(error: Error): void {
    if (this.#voiceFailureEmitted) return;
    this.#voiceFailureEmitted = true;
    this.emit(VoiceEvent.voiceFailed, {
      sessionId: this.#sessionId,
      guildId: this.#options.guildId,
      nodeId: this.#node.id,
      state: 'failed',
      error,
    });
  }

  #assertOpen(): void {
    if (this.#disposed) throw new Error('Discord session has been disposed');
    if (this.#lost)
      throw new SessionLostError(
        this.#node.id,
        [this.#options.guildId],
        'the owning client session expired',
      );
  }

  #assertGuildReady(): void {
    this.#assertOpen();
    if (!this.#guildCreated) throw new Error('remote Discord session is not connected');
    if (this.#node.status !== 'healthy') throw new NodeUnavailableError(this.#node.id);
  }
}

async function openSocket(
  nodeId: string,
  url: string,
  authorization: string,
  botUserId: string,
  timeoutMs: number,
  onSocketCreated: (socket: WebSocket) => void,
): Promise<WebSocket> {
  const socket = new WebSocket(url, {
    headers: { authorization, 'x-remedia-bot-id': botUserId },
  });
  onSocketCreated(socket);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(
      () => finish(new NodeUnavailableError(nodeId, 'connection timed out')),
      timeoutMs,
    );
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('open', onOpen);
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.off('unexpected-response', onUnexpectedResponse);
      if (error) {
        // ws may emit an error after aborting a handshake; retain a listener on this failed socket.
        socket.on('error', () => undefined);
        socket.terminate();
        reject(error);
      } else {
        resolve(socket);
      }
    };
    const onOpen = (): void => finish();
    const onError = (_error: Error): void =>
      finish(new NodeUnavailableError(nodeId, 'could not establish a WebSocket connection'));
    const onClose = (): void =>
      finish(new NodeUnavailableError(nodeId, 'connection closed during handshake'));
    const onUnexpectedResponse = (
      _request: import('node:http').ClientRequest,
      response: import('node:http').IncomingMessage,
    ): void => {
      response.resume();
      if (response.statusCode === 401) {
        finish(
          new RemediaRpcError(nodeId, 'authentication_failed', 'WebSocket authentication failed'),
        );
      } else if (response.statusCode === 400) {
        finish(
          new RemediaRpcError(
            nodeId,
            'invalid_bot_user_id',
            'WebSocket handshake rejected the bot identity',
          ),
        );
      } else {
        finish(
          new NodeUnavailableError(
            nodeId,
            `WebSocket handshake was rejected with HTTP ${response.statusCode ?? 'error'}`,
          ),
        );
      }
    };
    socket.once('open', onOpen);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.once('unexpected-response', onUnexpectedResponse);
  });
}

function toNodeStatistics(stats: NodeStatsResult, nodeId: string): NodeStatistics {
  if (
    !isRecord(stats) ||
    !isRecord(stats.players) ||
    !isRecord(stats.connections) ||
    !isCount(stats.players.active) ||
    !isCount(stats.players.maximum) ||
    stats.players.maximum < 1 ||
    !isCount(stats.connections.active) ||
    !isCount(stats.connections.maximum) ||
    stats.connections.maximum < 1 ||
    typeof stats.transportHealth !== 'string' ||
    typeof stats.processingHealth !== 'string' ||
    !isRecord(stats.cpu) ||
    !isRecord(stats.memory)
  ) {
    throw new ProtocolError(nodeId, 'node.stats response is malformed');
  }
  return {
    playersActive: stats.players.active,
    playersMaximum: stats.players.maximum,
    playersAvailable: Math.max(0, stats.players.maximum - stats.players.active),
    playbackActive:
      isRecord(stats.playback) && isCount(stats.playback.activeSessions)
        ? stats.playback.activeSessions
        : null,
    connectionsActive: stats.connections?.active ?? 0,
    connectionsMaximum: stats.connections?.maximum ?? 0,
    transportHealth: stats.transportHealth ?? 'unknown',
    processingHealth: stats.processingHealth ?? 'unknown',
    cpu: numberRecord(stats.cpu),
    memory: numberRecord(stats.memory),
    resources: stats.resources ? toResources(stats.resources) : null,
  };
}

function numberRecord(value: Record<string, unknown>): Record<string, number | null> {
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      typeof item === 'number' && Number.isFinite(item) ? item : null,
    ]),
  );
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function toStreamInfo(result: Record<string, unknown>, nodeId: string): AudioStreamInfo {
  if (typeof result.codec !== 'string' || !Number.isSafeInteger(result.streamIndex)) {
    throw new ProtocolError(nodeId, 'player.play response omitted stream metadata');
  }
  return {
    streamIndex: result.streamIndex as number,
    codec: result.codec,
    sampleRate: nullableNumber(result.sampleRate),
    channels: nullableNumber(result.channels),
    channelLayout: nullableString(result.channelLayout),
    durationMs: nullableNumber(result.durationMs),
    bitRate: nullableNumber(result.bitRate),
    metadata: isRecord(result.metadata) ? stringifyRecord(result.metadata) : {},
  };
}

function parsePlaybackSnapshot(value: Record<string, unknown>, nodeId: string): PlaybackSnapshot {
  if (
    !isPlaybackState(value.state) ||
    !Number.isSafeInteger(value.generation) ||
    !isRecord(value.position)
  ) {
    throw new ProtocolError(nodeId, 'player.state snapshot is malformed');
  }
  const position = value.position;
  let mediaMs: number | null = null;
  let mediaPositionAccuracy: PlaybackSnapshot['position']['mediaPositionAccuracy'] = null;
  if (isRecord(position.media)) {
    mediaMs = nullableNumber(position.media.positionMs);
    mediaPositionAccuracy =
      position.media.accuracy === 'timestamp' || position.media.accuracy === 'estimated'
        ? position.media.accuracy
        : null;
  }
  const mode =
    value.processingMode === 'passthrough' || value.processingMode === 'transcoding'
      ? value.processingMode
      : null;
  return {
    state: value.state,
    generation: value.generation as number,
    processingMode: mode,
    position: {
      mediaMs,
      mediaPositionAccuracy,
      submittedMs: nullableNumber(position.submittedMs) ?? 0,
      playedMs: nullableNumber(position.playedMs),
    },
    durationMs: nullableNumber(value.durationMs),
    source: isRecord(value.source) ? toStreamInfo(value.source, nodeId) : null,
    ...(typeof value.fallbackSeeking === 'boolean'
      ? { fallbackSeeking: value.fallbackSeeking }
      : {}),
    ...(isRecord(value.crossfade) &&
    value.crossfade.enabled === true &&
    Number.isSafeInteger(value.crossfade.durationMs) &&
    Number.isSafeInteger(value.crossfade.prepareBeforeMs)
      ? {
          crossfade: {
            enabled: true as const,
            durationMs: value.crossfade.durationMs as number,
            prepareBeforeMs: value.crossfade.prepareBeforeMs as number,
            curve: parseCrossfadeCurve(value.crossfade.curve) ?? ('equalPower' as const),
          },
        }
      : { crossfade: null }),
    staged: isRecord(value.staged) ? parseStageSnapshot(value.staged, nodeId) : null,
    filterGraph: nullableString(value.filterGraph),
    volume: typeof value.volume === 'number' ? value.volume : 1,
    lastError:
      isRecord(value.lastError) &&
      typeof value.lastError.code === 'string' &&
      typeof value.lastError.message === 'string'
        ? { code: value.lastError.code, message: value.lastError.message }
        : null,
  };
}

function completionFromSnapshot(
  snapshot: PlaybackSnapshot,
  generation: number,
): PlaybackCompletion | undefined {
  if (snapshot.generation !== generation) return undefined;
  if (
    snapshot.state === 'completed' ||
    snapshot.state === 'failed' ||
    snapshot.state === 'stopped'
  ) {
    return { generation, state: snapshot.state };
  }
  return undefined;
}

function isRetryableConnectionError(error: unknown): boolean {
  if (error instanceof ProtocolError) return false;
  if (error instanceof RemediaRpcError && error.code === 'authentication_failed') return false;
  return true;
}

function completionKey(guildId: string, generation: number): string {
  return `${guildId}:${generation}`;
}

function emptyPlaybackSnapshot(): PlaybackSnapshot {
  return {
    state: 'idle',
    generation: 0,
    processingMode: null,
    position: { mediaMs: null, mediaPositionAccuracy: null, submittedMs: 0, playedMs: null },
    durationMs: null,
    source: null,
    filterGraph: null,
    volume: 1,
    lastError: null,
  };
}

function normalizeVoiceState(value: string | null): VoiceConnectionState {
  if (
    value === 'negotiating_dave' ||
    value === 'connected' ||
    value === 'reconnecting' ||
    value === 'disconnecting' ||
    value === 'failed'
  )
    return value;
  return 'disconnected';
}

function isPlaybackState(value: unknown): value is PlaybackSnapshot['state'] {
  return (
    value === 'idle' ||
    value === 'starting' ||
    value === 'playing' ||
    value === 'pausing' ||
    value === 'resuming' ||
    value === 'paused' ||
    value === 'stopping' ||
    value === 'stopped' ||
    value === 'completed' ||
    value === 'failed'
  );
}

function isActiveState(state: PlaybackState): boolean {
  return (
    state === 'starting' ||
    state === 'playing' ||
    state === 'pausing' ||
    state === 'resuming' ||
    state === 'paused' ||
    state === 'stopping'
  );
}

function isTerminalState(
  state: PlaybackState,
): state is Extract<PlaybackState, 'completed' | 'failed' | 'stopped'> {
  return state === 'completed' || state === 'failed' || state === 'stopped';
}

function parseGuildList(value: unknown, nodeId: string): GuildSnapshot[] {
  if (!isRecord(value) || !Array.isArray(value.guilds)) {
    throw new ProtocolError(nodeId, 'guild.list response is malformed');
  }
  return value.guilds.map((guild) => parseGuildSnapshot(guild, nodeId));
}

function parseGuildSnapshot(value: unknown, nodeId: string): GuildSnapshot {
  if (
    !isRecord(value) ||
    typeof value.guildSessionId !== 'string' ||
    !isSnowflake(value.guildId) ||
    !isSnowflake(value.botUserId) ||
    !isRecord(value.playback) ||
    (value.voiceState !== null && typeof value.voiceState !== 'string')
  ) {
    throw new ProtocolError(nodeId, 'guild snapshot is malformed');
  }
  parsePlaybackSnapshot(value.playback, nodeId);
  return {
    guildSessionId: value.guildSessionId,
    guildId: value.guildId,
    botUserId: value.botUserId,
    playback: value.playback,
    voiceState: value.voiceState,
  };
}

function isSnowflake(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) return false;
  const parsed = BigInt(value);
  return parsed > 0n && parsed <= 18_446_744_073_709_551_615n;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringifyRecord(value: Record<string, unknown>): Record<string, string> {
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  return Object.fromEntries(entries);
}

function nullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNonnegativeInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Fail closed on malformed or absent capability metadata from older servers. */
function parseNodeCapabilities(input: unknown): import('./types.js').NodeCapabilities {
  const fallback: import('./types.js').CrossfadeCapability = {
    configured: false,
    available: false,
    durationMs: 5000,
    prepareBeforeMs: 30000,
    curve: 'equalPower',
    curves: ['equalPower'],
  };
  const pluginOperations = parsePluginOperations(
    isRecord(input) ? input.pluginOperations : undefined,
  );

  // Nodes that predate fallback seeking omit the capability.
  const fallbackSeeking = {
    available:
      isRecord(input) &&
      isRecord(input.fallbackSeeking) &&
      input.fallbackSeeking.available === true,
  };

  if (!isRecord(input) || !isRecord(input.crossfade))
    return { crossfade: fallback, fallbackSeeking, pluginOperations };
  const fade = input.crossfade;
  const configured = fade.configured === true;
  const available = fade.available === true && configured;
  const durationMs =
    typeof fade.durationMs === 'number' &&
    Number.isSafeInteger(fade.durationMs) &&
    fade.durationMs >= 1000 &&
    fade.durationMs <= 30000
      ? fade.durationMs
      : fallback.durationMs;
  const prepareBeforeMs =
    typeof fade.prepareBeforeMs === 'number' &&
    Number.isSafeInteger(fade.prepareBeforeMs) &&
    fade.prepareBeforeMs >= 5000 &&
    fade.prepareBeforeMs <= 120000
      ? fade.prepareBeforeMs
      : fallback.prepareBeforeMs;
  // Nodes that predate the adaptive curve omit `curves` and only mix equal-power.
  const curves = Array.isArray(fade.curves)
    ? CROSSFADE_CURVES.filter((curve) => (fade.curves as unknown[]).includes(curve))
    : fallback.curves;
  const curve = parseCrossfadeCurve(fade.curve);
  return {
    crossfade: {
      configured,
      available: available && curve !== undefined && curves.includes(curve),
      durationMs,
      prepareBeforeMs,
      curve: curve ?? fallback.curve,
      curves,
    },
    fallbackSeeking,
    pluginOperations,
  };
}

const CROSSFADE_CURVES: readonly import('./types.js').CrossfadeCurve[] = ['equalPower', 'adaptive'];

/** Narrow an untrusted wire value to a curve this client knows. */
function parseCrossfadeCurve(value: unknown): import('./types.js').CrossfadeCurve | undefined {
  return CROSSFADE_CURVES.find((curve) => curve === value);
}

function requestOptions(options: { signal?: AbortSignal; timeoutMs?: number }): {
  signal?: AbortSignal;
  timeoutMs?: number;
} {
  return {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };
}

const PLUGIN_HOST_STATUSES: ReadonlySet<string> = new Set([
  'healthy',
  'degraded',
  'unavailable',
  'unknown',
  'shutting_down',
]);

/** Validate a `plugin.list` response and tag every host with the node that owns it. */
function parsePluginHosts(input: unknown, nodeId: string): readonly PluginHostDescriptor[] {
  const invalid = (): never => {
    throw new ProtocolError(nodeId, 'plugin.list response is malformed');
  };

  if (!isRecord(input) || !Array.isArray(input.hosts)) return invalid();

  return input.hosts.map((host: unknown): PluginHostDescriptor => {
    if (
      !isRecord(host) ||
      typeof host.hostId !== 'string' ||
      typeof host.status !== 'string' ||
      !PLUGIN_HOST_STATUSES.has(host.status) ||
      !Array.isArray(host.operations)
    )
      return invalid();

    return {
      nodeId,
      hostId: host.hostId,
      status: host.status as PluginHostStatus,
      operations: host.operations.map((operation: unknown): PluginOperationDescriptor => {
        if (
          !isRecord(operation) ||
          typeof operation.pluginId !== 'string' ||
          typeof operation.operation !== 'string'
        )
          return invalid();

        return { pluginId: operation.pluginId, operation: operation.operation };
      }),
    };
  });
}

function parsePluginOperations(input: unknown): import('./types.js').PluginOperationsCapability {
  if (!isRecord(input) || input.available !== true || !Array.isArray(input.hosts))
    return { available: false, hosts: [], forwarding: false };

  return {
    available: true,
    hosts: input.hosts.filter((host): host is string => typeof host === 'string'),
    // Servers which predate generic forwarding omit the field, so it fails closed.
    forwarding: isRecord(input.forwarding) && input.forwarding.available === true,
  };
}

/** Wire representation of a source accepted by `player.play` and `player.stage.next`. */
type RemoteWireSource =
  | { type: 'url'; url: string; headers?: Record<string, string> }
  | { type: 'file'; path: string }
  | { type: 'operation'; hostId: string; pluginId: string; operation: string; input: unknown };

function isOperationSource(
  source: MediaSource,
): source is import('./types.js').OperationMediaSource {
  return 'hostId' in source && 'pluginId' in source && 'operation' in source;
}

/**
 * Convert a media source for a remote node and enforce explicit capability negotiation.
 * Operation sources are never downgraded: a node which lacks the capability or the host rejects them.
 */
function toRemoteSource(
  source: MediaSource,
  capabilities: import('./types.js').NodeCapabilities | undefined,
  nodeId: string,
  purpose: string,
): RemoteWireSource {
  if ('buffer' in source || 'stream' in source) {
    throw new UnsupportedMediaSourceError(
      `remote Remedia nodes accept only server-accessible { url }, { file } and plugin operation sources (${purpose})`,
    );
  }

  if (isOperationSource(source)) {
    for (const field of ['hostId', 'pluginId', 'operation'] as const) {
      if (typeof source[field] !== 'string' || source[field].length === 0)
        throw new TypeError(`operation source ${field} must be a non-empty string`);
    }

    if (source.input === undefined) throw new TypeError('operation source input is required');

    if (!capabilities?.pluginOperations.available) {
      throw new UnsupportedMediaSourceError(
        `Remedia node ${nodeId} does not support plugin operation sources`,
      );
    }

    if (!capabilities.pluginOperations.hosts.includes(source.hostId)) {
      throw new UnsupportedMediaSourceError(
        `Remedia node ${nodeId} has no plugin host configured with ID ${source.hostId}`,
      );
    }

    return {
      type: 'operation',
      hostId: source.hostId,
      pluginId: source.pluginId,
      operation: source.operation,
      input: source.input,
    };
  }

  return 'url' in source
    ? { type: 'url', url: source.url, ...(source.headers ? { headers: source.headers } : {}) }
    : { type: 'file', path: source.file };
}

function parseStageSnapshot(input: unknown, nodeId: string): import('./types.js').StageSnapshot {
  if (
    !isRecord(input) ||
    typeof input.entryId !== 'string' ||
    !Number.isSafeInteger(input.expectedGeneration) ||
    !Number.isSafeInteger(input.queueRevision) ||
    !Number.isSafeInteger(input.sourceRevision) ||
    (input.state !== 'preparing' && input.state !== 'ready' && input.state !== 'failed')
  )
    throw new ProtocolError(nodeId, 'server returned an invalid staged-source snapshot');
  return {
    entryId: input.entryId,
    expectedGeneration: input.expectedGeneration as number,
    queueRevision: input.queueRevision as number,
    sourceRevision: input.sourceRevision as number,
    state: input.state,
    bufferedMs: typeof input.bufferedMs === 'number' ? input.bufferedMs : 0,
    info: isRecord(input.source) ? toStreamInfo(input.source, nodeId) : null,
    error: typeof input.error === 'string' ? input.error : null,
  };
}

function toResources(
  value: import('./types.js').ProcessResourceStatistics,
): import('./types.js').ProcessResourceStatistics | null {
  if (!isRecord(value) || !isRecord(value.memory) || !isRecord(value.cpu)) return null;
  const finite = (item: unknown): number | null =>
    typeof item === 'number' && Number.isFinite(item) && item >= 0 ? item : null;
  return {
    memory: numberRecord(value.memory),
    cpu: numberRecord(value.cpu),
    collectedAtUnixMs: finite(value.collectedAtUnixMs),
    cpuSampleIntervalMs: finite(value.cpuSampleIntervalMs),
    samplingIntervalMs: finite(value.samplingIntervalMs) ?? 1000,
    collectionDurationMs: finite(value.collectionDurationMs),
    openHandles: finite(value.openHandles),
  };
}
