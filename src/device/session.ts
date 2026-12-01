import { MapBuilderWorker, type MapMessage } from '../workers/route-map';
import { CorridorError, mapRadius, validRadius } from '../maps/corridor';
import type { PreviewRoute, PreviewTile } from '../maps/preview';
import { matchesRte, readDeviceRoute, type RouteDownload } from './route-download';
import { DeviceError } from './mcumgr';
import { DeviceConnectionSession } from './connection-session';
import { transportSupported, type TransportKind } from './config';
import {
  RouteClient,
  routeFailure,
  mapGroup,
  type DeviceRoute,
  type Catalog,
  type RouteStatus,
} from './routes';
import { createUpload, terminalUpload, transferRoute, type UploadJob, type UploadProgress } from './upload';

interface MapDraft {
  route: DeviceRoute;
  info: { size: number; rev: bigint };
  radius: number;
  preview?: PreviewRoute;
  roads: PreviewTile[];
  result?: { radius: number; bytes: Uint8Array<ArrayBuffer> };
  stage?: 'download' | 'generate';
  done: number;
  total: number;
}
export interface DeviceSnapshot {
  connected: boolean;
  transport: TransportKind;
  remembered: boolean;
  deviceName: string;
  busy: 'connecting' | 'refreshing' | 'uploading' | 'deleting' | 'mapping' | null;
  status?: RouteStatus;
  catalog?: Catalog;
  mapDraft?: MapDraft;
  mapName?: string;
  progress?: UploadProgress;
  pending: boolean;
  totalBytes: number;
  transferBytes?: Uint8Array;
  completedId?: number;
  cancelling: boolean;
  error?: unknown;
}

// Shared by the send preview and device manager. Upload bytes stay fixed across views
// and reconnects; a pending transaction cannot be moved to a different device.
export class DeviceSession {
  private state: DeviceSnapshot = {
    connected: false,
    transport: 'ble',
    remembered: false,
    deviceName: '',
    busy: null,
    pending: false,
    cancelling: false,
    totalBytes: 0,
  };
  private listeners = new Set<() => void>();
  readonly connectionSession: DeviceConnectionSession;
  private readonly ownsConnection: boolean;
  private readonly unsubscribe: () => void;
  private connectionTarget?: string;
  private download?: RouteDownload;
  private generation?: AbortController;
  private mapWorker?: MapBuilderWorker;
  constructor(connectionSession?: DeviceConnectionSession) {
    this.ownsConnection = !connectionSession;
    this.connectionSession = connectionSession ?? new DeviceConnectionSession();
    const sync = () => {
      const connection = this.connectionSession.snapshot();
      const target = connection.target;
      const changed =
        connection.connected && this.connectionTarget !== undefined && target !== this.connectionTarget;
      if (changed) this.download = undefined;
      if (!connection.connected || changed) this.generation?.abort();
      if (connection.connected) this.connectionTarget = target;
      this.update({
        connected: connection.connected && connection.mode === 'application',
        transport: connection.transport,
        remembered: connection.remembered,
        deviceName: connection.deviceName,
        ...(!connection.connected && { status: undefined, catalog: undefined }),
        ...(changed && {
          mapDraft: undefined,
          mapName: undefined,
          progress: undefined,
          transferBytes: undefined,
          completedId: undefined,
          totalBytes: 0,
          error: undefined,
        }),
      });
    };
    this.unsubscribe = this.connectionSession.subscribe(sync);
    sync();
  }
  private job?: UploadJob;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.state;
  private update(values: Partial<DeviceSnapshot>) {
    if ('mapDraft' in values && !values.mapDraft) {
      this.generation?.abort();
      this.mapWorker?.close();
      this.mapWorker = undefined;
    }
    this.state = { ...this.state, ...values };
    this.listeners.forEach((listener) => listener());
  }
  private client() {
    return new RouteClient(
      this.connectionSession.request('routes'),
      this.connectionSession.snapshot().profile,
      this.connectionSession.packetLimit(),
    );
  }
  private async run(busy: NonNullable<DeviceSnapshot['busy']>, action: () => Promise<void>) {
    if (this.state.busy || !this.connectionSession.claim('routes')) return;
    this.update({ busy, error: undefined });
    try {
      await action();
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) this.update({ error });
    } finally {
      this.update({ busy: null });
      if (!this.job) this.connectionSession.release('routes');
    }
  }
  private async openConnection(chooseAnother = false) {
    if (chooseAnother)
      this.update({ progress: undefined, transferBytes: undefined, completedId: undefined, totalBytes: 0 });
    await this.connectionSession.ensure('routes', chooseAnother);
  }
  connect = (chooseAnother = false) =>
    this.run('connecting', async () => {
      if (chooseAnother && this.job) return;
      await this.openConnection(chooseAnother);
      await this.readCatalog();
    });
  supported = () => transportSupported(this.state.transport);
  cancelConnection = () => this.connectionSession.cancelConnection();
  disconnect = () => this.connectionSession.disconnect();
  dispose = () => {
    this.generation?.abort();
    this.mapWorker?.close();
    this.unsubscribe();
    this.connectionSession.release('routes');
    if (this.ownsConnection) this.connectionSession.dispose();
    this.listeners.clear();
  };
  private async readCatalog() {
    const client = this.client();
    const status = await client.status();
    this.update({ status, catalog: undefined });
    if (status.storage !== 'ready') throw routeFailure(status.error || 12);
    const catalog = await client.list();
    const selected = this.state.mapDraft?.route;
    const entry = selected && catalog.items.find((item) => item.id === selected.id);
    this.update({
      catalog,
      ...(selected &&
        (!entry ||
          entry.crc !== selected.crc ||
          entry.size !== selected.size ||
          entry.state !== 'ready' ||
          entry.inUse) && { mapDraft: undefined }),
    });
  }
  refresh = () => this.run('refreshing', () => this.readCatalog());
  delete = (id: number, rev: bigint) =>
    this.run('deleting', async () => {
      if (this.job) return;
      try {
        await this.client().delete(id, rev);
        if (id === this.state.completedId)
          this.update({ progress: undefined, transferBytes: undefined, completedId: undefined });
      } catch (error) {
        // Refresh an obsolete snapshot but never silently retry a destructive operation.
        await this.readCatalog().catch(() => {});
        throw error;
      }
      await this.readCatalog();
    });
  selectMap = (route: DeviceRoute) =>
    this.run('mapping', async () => {
      if (this.job || route.inUse || route.state !== 'ready') return;
      this.update({ mapDraft: undefined, mapName: undefined, progress: undefined });
      const info = await this.client().mapInfo(route.id);
      this.update({ mapDraft: { route, info, radius: mapRadius.default, roads: [], done: 0, total: 0 } });
      await this.prepareMap();
    });
  closeMap = () => {
    this.update({ mapDraft: undefined });
  };
  private async currentRoute(client: RouteClient, route: DeviceRoute) {
    const catalog = await client.list();
    this.update({ catalog });
    const found = catalog.items.find((item) => item.id === route.id);
    if (
      !found ||
      found.state !== 'ready' ||
      found.size !== route.size ||
      found.crc !== route.crc ||
      found.inUse
    ) {
      this.update({ mapDraft: undefined });
      throw routeFailure(found?.inUse ? 4 : 11);
    }
    return found;
  }
  private receiveMap = (message: MapMessage) => {
    const draft = this.state.mapDraft;
    if (!draft) return;
    switch (message.type) {
      case 'route':
        return this.update({ mapDraft: { ...draft, preview: message.preview } });
      case 'roads':
        return this.update({ mapDraft: { ...draft, roads: [...draft.roads, message.tile] } });
      case 'progress':
        return this.update({ mapDraft: { ...draft, done: message.done, total: message.total } });
      case 'result':
        if (message.radius === draft.radius)
          this.update({
            mapDraft: {
              ...draft,
              result: { radius: message.radius, bytes: message.bytes },
              stage: undefined,
            },
          });
        return;
      case 'error':
        if (message.id === undefined) {
          this.mapWorker?.close();
          this.mapWorker = undefined;
        }
        this.update({
          mapDraft: { ...draft, stage: undefined, result: undefined },
          error: new CorridorError(message.code),
        });
    }
  };
  setMapRadius = (radius: number) => {
    const draft = this.state.mapDraft;
    if (!draft || radius === draft.radius || !validRadius(radius) || this.state.busy === 'uploading') return;
    this.update({
      mapDraft: {
        ...draft,
        radius,
        result: undefined,
        stage: this.mapWorker ? 'generate' : draft.stage,
        done: 0,
        total: 0,
      },
      error: undefined,
    });
    this.mapWorker?.build(radius, 180);
  };
  retryMap = () =>
    this.run('mapping', async () => {
      const draft = this.state.mapDraft;
      if (!draft || !this.state.connected) return;
      if (!this.mapWorker) return this.prepareMap();
      this.update({ mapDraft: { ...draft, stage: 'generate', done: 0, total: 0, result: undefined } });
      this.mapWorker.build(draft.radius);
    });
  private async prepareMap() {
    const draft = this.state.mapDraft!;
    const controller = new AbortController();
    this.generation = controller;
    const signal = controller.signal;
    const update = (values: Partial<MapDraft>) => {
      signal.throwIfAborted();
      this.update({ mapDraft: { ...this.state.mapDraft!, ...values } });
    };
    try {
      update({
        preview: undefined,
        roads: [],
        result: undefined,
        stage: 'download',
        done: 0,
        total: draft.route.size,
      });
      const client = this.client(),
        route = await this.currentRoute(client, draft.route);
      const limits = await client.mapStatus();
      if (limits.storage !== 'ready') throw new DeviceError('device', mapGroup, limits.error || 12);
      const info = await client.mapInfo(route.id);
      update({ info });
      let bytes = this.state.transferBytes;
      if (!matchesRte(bytes, route)) {
        if (
          route.size < 18 ||
          route.size > (this.state.status?.maxFileSize ?? 0) ||
          route.size > 64 * 1024 * 1024
        )
          throw routeFailure(6);
        if (
          !this.download ||
          this.download.route.id !== route.id ||
          this.download.route.size !== route.size ||
          this.download.route.crc !== route.crc
        ) {
          this.download = { route, bytes: new Uint8Array(route.size), off: 0 };
        } else this.download.route = route;
        bytes = await readDeviceRoute(client, this.download, signal, (done) => update({ done }));
      }
      update({ stage: 'generate', done: 0, total: 0 });
      this.mapWorker = new MapBuilderWorker(
        { type: 'open', rte: bytes, crc: route.crc, limit: limits.maxFileSize },
        this.receiveMap,
      );
      this.mapWorker.build(this.state.mapDraft!.radius);
    } finally {
      this.generation = undefined;
      if (!this.mapWorker && this.state.mapDraft)
        this.update({ mapDraft: { ...this.state.mapDraft, stage: undefined } });
    }
  }
  installMap = () =>
    this.run('uploading', async () => {
      const draft = this.state.mapDraft;
      if (!draft?.result || draft.result.radius !== draft.radius || this.job || !this.state.connected) return;
      const client = this.client(),
        route = await this.currentRoute(client, draft.route);
      const status = await client.mapStatus();
      if (status.storage !== 'ready') throw new DeviceError('device', mapGroup, status.error || 12);
      const info = await client.mapInfo(route.id);
      if (info.rev !== draft.info.rev || info.size !== draft.info.size) {
        this.update({ mapDraft: { ...draft, info } });
        throw routeFailure(11);
      }
      const bytes = draft.result.bytes;
      if (bytes.length <= 24 || bytes.length > status.maxFileSize)
        throw new DeviceError('device', mapGroup, 6);
      const reserve = Math.max(4096, client.profile.routeReserveBytes);
      if (status.freeBytes + BigInt(info.size) < BigInt(bytes.length + reserve))
        throw new DeviceError('device', mapGroup, 5);
      this.job = { ...createUpload(bytes), map: route, replaced: info };
      this.update({
        pending: true,
        mapName: route.name,
        mapDraft: undefined,
        transferBytes: undefined,
        completedId: undefined,
        progress: undefined,
        totalBytes: bytes.length,
      });
      await this.upload();
    });
  send = (bytes: Uint8Array) =>
    this.run(this.state.connected ? 'uploading' : 'connecting', async () => {
      if (this.job) return;
      // Freeze before the first await; exported bytes may be regenerated by the UI.
      const job = createUpload(bytes);
      this.update({
        mapName: undefined,
        mapDraft: undefined,
        transferBytes: job.bytes,
        completedId: undefined,
        progress: undefined,
        totalBytes: job.bytes.length,
      });
      if (!this.state.connected) await this.openConnection();
      this.update({ busy: 'uploading' });
      const status = await this.client().status();
      this.update({ status });
      if (status.storage !== 'ready') throw routeFailure(status.error || 12);
      if (!bytes.length || bytes.length > status.maxFileSize || status.count >= status.maxFiles)
        throw routeFailure(6);
      if (
        status.freeBytes <
        BigInt(bytes.length) + BigInt(this.connectionSession.snapshot().profile.routeReserveBytes)
      )
        throw routeFailure(5);
      job.previousIds = new Set((await this.client().list()).items.map((item) => item.id));
      this.job = job;
      this.update({ pending: true, progress: undefined, totalBytes: job.bytes.length });
      await this.upload();
    });
  resume = () =>
    this.run(this.state.connected ? 'uploading' : 'connecting', async () => {
      if (!this.job) return;
      if (!this.state.connected) await this.openConnection();
      this.update({ busy: 'uploading' });
      await this.upload();
    });
  cancel = () => {
    if (!this.job || this.job.remote?.state === 'verifying' || this.job.remote?.state === 'ready') return;
    this.job.cancelRequested = true;
    this.update({ cancelling: true });
    if (!this.state.busy) void this.resume();
  };
  abandon = () => {
    if (this.state.busy) return;
    this.job = undefined;
    this.update({
      pending: false,
      progress: undefined,
      mapName: undefined,
      transferBytes: undefined,
      totalBytes: 0,
      completedId: undefined,
      cancelling: false,
      error: undefined,
    });
    this.connectionSession.release('routes');
  };
  private async upload() {
    const job = this.job;
    if (!job) return;
    try {
      await transferRoute(this.client(), job, (progress) =>
        this.update({ progress, ...(progress.state === 'verifying' && { cancelling: false }) }),
      );
    } catch (error) {
      if (job.uploadId === undefined && error instanceof DeviceError && error.kind === 'device') {
        this.job = undefined;
        this.update({ pending: false, cancelling: false });
      }
      throw error;
    } finally {
      if (terminalUpload(job)) {
        this.job = undefined;
        this.update({
          pending: false,
          cancelling: false,
          completedId: job.remote!.state === 'ready' ? job.remote!.routeId : undefined,
          ...(!['ready', 'cancelled'].includes(job.remote!.state) && { progress: undefined }),
        });
      }
    }
    // Upload success remains visible even if refreshing the catalog subsequently fails.
    await this.readCatalog();
  }
}
