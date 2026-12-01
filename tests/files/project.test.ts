import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { loadProject, saveProject } from '../../src/files';
import { loadDraft, saveDraft } from '../../src/platform/storage/draft';
import { emptyRoute, type RouteDocument } from '../../src/domain/model';

const doc: RouteDocument = {
  name: 'Mountain loop 🏔',
  elevationReference: 0,
  vertices: [
    { id: 'v0', lat: 10, lon: 20 },
    { id: 'v1', lat: 10.5, lon: 20.5 },
  ],
  elevation: [{ anchor: { vertexId: 'v0', fraction: 0.25 }, height: null }],
  stations: [
    { id: 's', name: '', kind: 'cp', boundary: true, anchor: null, plannedArrivalElapsedS: 4294967295 },
  ],
  rte: { distanceDm: [0, 5000], indexBlockSizes: [2] },
};

describe('versioned route projects', () => {
  it('round trips incomplete documents, independent samples and RTE context', () => {
    expect(loadProject(saveProject(doc))).toEqual(doc);
    expect(loadProject(saveProject(emptyRoute()))).toEqual(emptyRoute());
  });
  it.each([0, -1, 1.5, 4294967296, null, '900'])('rejects invalid saved arrival %j', (value) => {
    const file = JSON.parse(saveProject(doc));
    file.document.stations[0].plannedArrivalElapsedS = value;
    expect(() => loadProject(JSON.stringify(file))).toThrowError(
      expect.objectContaining({ code: 'invalid-project' }),
    );
  });
  it('distinguishes unsupported project versions from malformed data', () => {
    const file = JSON.parse(saveProject(doc));
    expect(() => loadProject(JSON.stringify({ ...file, version: 1 }))).toThrowError(
      expect.objectContaining({ code: 'project-version' }),
    );
    expect(file.version).toBe(2);
    expect(() => loadProject('{')).toThrowError(expect.objectContaining({ code: 'invalid-project' }));
  });
  it.each([
    (value: RouteDocument) => {
      value.stations[0].boundary = false;
    },
    (value: RouteDocument) => {
      value.stations[0].kind = 'start';
    },
    (value: RouteDocument) => {
      value.vertices[0].lon = 190;
    },
    (value: RouteDocument) => {
      value.vertices[1].id = 'v0';
    },
    (value: RouteDocument) => {
      value.stations[0].anchor = { vertexId: 'missing', fraction: 0 };
    },
    (value: RouteDocument) => {
      value.elevation[0].anchor = { vertexId: 'v1', fraction: 0.5 };
    },
    (value: RouteDocument) => {
      value.rte!.distanceDm = [0, 0];
    },
  ])('rejects structurally invalid project contents', (edit) => {
    const file = JSON.parse(saveProject(doc));
    edit(file.document);
    expect(() => loadProject(JSON.stringify(file))).toThrowError(
      expect.objectContaining({ code: 'invalid-project' }),
    );
  });
});

describe('browser draft recovery', () => {
  it('keeps the v1 draft separate and recovers the last committed v2 edit', async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('route-studio', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('drafts');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => resolve(open.result);
    });
    const oldDraft = {
      project: JSON.stringify({ format: 'route-studio', version: 1, document: emptyRoute() }),
      backedUp: false,
    };
    try {
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction('drafts', 'readwrite');
        transaction.objectStore('drafts').put(oldDraft, 'current');
        transaction.onabort = () => reject(transaction.error);
        transaction.oncomplete = () => resolve();
      });
      expect(await loadDraft()).toBeNull();
      const latest = { doc: { ...doc, name: 'Latest' }, backedUp: false };
      await Promise.all([saveDraft({ doc, backedUp: true }), saveDraft(latest)]);
      expect(await loadDraft()).toEqual(latest);
      await saveDraft({ ...latest, backedUp: true });
      expect(await loadDraft()).toEqual({ ...latest, backedUp: true });

      const old = await new Promise<unknown>((resolve, reject) => {
        const request = db.transaction('drafts').objectStore('drafts').get('current');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      expect(old).toEqual(oldDraft);
    } finally {
      db.close();
    }
  });
});
