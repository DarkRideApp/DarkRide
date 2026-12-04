import { describe, it, expect, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema';
import { AiToolRegistry } from '../ai-tools';
import { registerAllTools } from '../ai-tool-definitions';
import { SourceRegistry } from '../apk-sources/registry';
import type { RemoteApkSource } from '../apk-sources/types';
import { trackApp } from '../track-app';
import { createTestDb } from '../../test-utils/create-test-db';

vi.mock('../../websocket/index', () => ({ broadcastToAll: vi.fn() }));

function fakeSource(id: string, label: string, defaultEnabled: boolean): RemoteApkSource {
  return {
    id, label,
    isConfigured: () => true,
    defaultEnabled: () => defaultEnabled,
    checkVersion: vi.fn(async () => ({ versionName: '1.0.0' })),
    downloadApk: vi.fn(async () => ({ success: false })),
    storeUrl: (pkg: string) => `https://example.test/${id}/${pkg}`,
  };
}

function harness() {
  const db = createTestDb() as any;
  const sourceRegistry = new SourceRegistry()
    .register(fakeSource('playstore', 'Google Play', true))
    .register(fakeSource('qq', 'Tencent', false))
    .register(fakeSource('apkpure', 'APKPure', false));
  const apkTracker = { checkRemoteSource: vi.fn(async () => ({ newVersionId: 7 })) };
  const registry = new AiToolRegistry();
  registerAllTools(registry, db, { bridgeManager: {} as any, sourceRegistry, apkTracker });
  const tool = (name: string) => {
    for (const ctx of registry.listContexts()) {
      const t = registry.getToolsForContext(ctx).find(x => x.name === name);
      if (t) return t;
    }
    throw new Error(`${name} not registered`);
  };
  const sourcesOf = (id: number) => db.select().from(schema.appSources)
    .where(eq(schema.appSources.trackedAppId, id)).all()
    .map((r: any) => [r.source, !!r.enabled]).sort();
  return { db, sourceRegistry, apkTracker, registry, tool, sourcesOf };
}

describe('track_app tool', () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => { h = harness(); });

  it('tracks a new package with the Play Store on by default and no download', async () => {
    const out: any = await h.tool('track_app').execute({ packageName: 'com.example.park' });
    expect(out.created).toBe(true);
    expect(out.autoAnalyse).toBe(false);
    expect(out.fetchStarted).toEqual([]);
    expect(h.sourcesOf(out.trackedAppId)).toEqual([['apkpure', false], ['playstore', true], ['qq', false]]);
    expect(h.apkTracker.checkRemoteSource).not.toHaveBeenCalled();
  });

  it('applies a source selection, autoAnalyse and an immediate fetch from each enabled source', async () => {
    const out: any = await h.tool('track_app').execute({
      packageName: 'com.example.park',
      sources: { playstore: false, apkpure: true, bogus: true },
      fetch: true,
      autoAnalyse: true,
    });
    expect(out.autoAnalyse).toBe(true);
    expect(h.sourcesOf(out.trackedAppId)).toEqual([['apkpure', true], ['playstore', false], ['qq', false]]);
    expect(out.fetchStarted).toEqual(['apkpure']);
    expect(h.apkTracker.checkRemoteSource).toHaveBeenCalledTimes(1);
    expect(h.apkTracker.checkRemoteSource).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: 'com.example.park' }),
      expect.objectContaining({ id: 'apkpure' }),
      { force: true },
    );
  });

  it('re-tracking changes stores on the same app; omitted autoAnalyse is left alone', async () => {
    const first: any = await h.tool('track_app').execute({ packageName: 'com.example.park', autoAnalyse: true });
    const again: any = await h.tool('track_app').execute({ packageName: 'com.example.park', sources: { qq: true } });
    expect(again.created).toBe(false);
    expect(again.trackedAppId).toBe(first.trackedAppId);
    expect(again.autoAnalyse).toBe(true);
    expect(h.sourcesOf(again.trackedAppId)).toContainEqual(['qq', true]);
  });

  it('reports the updated autoAnalyse value when re-tracking changes it', async () => {
    await h.tool('track_app').execute({ packageName: 'com.example.park' });
    const again: any = await h.tool('track_app').execute({ packageName: 'com.example.park', autoAnalyse: true });
    expect(again.autoAnalyse).toBe(true);
  });

  it('rejects an invalid package name without writing a row', async () => {
    const out: any = await h.tool('track_app').execute({ packageName: '../../etc/passwd' });
    expect(out.error).toBe('Invalid packageName');
    expect(h.db.select().from(schema.trackedApps).all()).toHaveLength(0);
  });

  it('needs core.apk:manage, asks no confirmation, and is refused in unattended runs', () => {
    const t: any = h.tool('track_app');
    expect(t.requiredScope).toBe('core.apk:manage');
    expect(h.registry.requiresConfirmation('track_app')).toBe(false);
    expect(t.allowUnattended).toBe(false);
  });

  it('offers every registered store in track_app, set_app_source and fetch_app_from_source', () => {
    for (const name of ['set_app_source', 'fetch_app_from_source']) {
      expect((h.tool(name) as any).inputSchema.properties.source.enum).toEqual(['playstore', 'qq', 'apkpure']);
    }
    expect(Object.keys((h.tool('track_app') as any).inputSchema.properties.sources.properties))
      .toEqual(['playstore', 'qq', 'apkpure']);
    expect((h.tool('fetch_app_from_source') as any).description).toContain('"apkpure" (APKPure)');
  });

  it('shares one in-flight download with the REST path for the same app and store', async () => {
    let release!: () => void;
    h.apkTracker.checkRemoteSource.mockImplementation(
      () => new Promise(resolve => { release = () => resolve({ newVersionId: 7 }); }),
    );
    const deps = { sourceRegistry: h.sourceRegistry, apkTracker: h.apkTracker };
    trackApp(h.db, deps, { packageName: 'com.example.park', fetch: true });
    await h.tool('track_app').execute({ packageName: 'com.example.park', fetch: true });
    expect(h.apkTracker.checkRemoteSource).toHaveBeenCalledTimes(1);
    release();
  });
});

describe('track_app without a source registry', () => {
  it('falls back to the historical store list in the schemas', () => {
    const registry = new AiToolRegistry();
    registerAllTools(registry, createTestDb() as any, { bridgeManager: {} as any });
    const fetchTool: any = registry.getToolsForContext('apk-analysis').find(t => t.name === 'fetch_app_from_source');
    expect(fetchTool.inputSchema.properties.source.enum).toEqual(['playstore', 'qq']);
  });
});
