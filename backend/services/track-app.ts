import { eq } from 'drizzle-orm';
import { trackedApps, appSources } from '../db/schema';
import type { AppDatabase } from '../db/index';
import { ensureAppSources } from './apk-sources';
import type { RemoteApkSource } from './apk-sources/types';
import type { SourceRegistry } from './apk-sources/registry';
import { isValidPackageName } from '../utils/validators';

/**
 * Start tracking an Android package, shared by `POST /v1/apps/track` and the
 * `track_app` AI/MCP tool so both behave identically: same validation, same
 * store seeding, same coalesced fetch.
 */

type FetchResult = { newVersionId: number | null; error?: string; notFound?: boolean };

/** The one tracker method this module needs; typed structurally so tests can pass a fake. */
export interface RemoteFetcher {
  checkRemoteSource: (
    app: { id: number; packageName: string; appName: string | null },
    source: RemoteApkSource,
    opts?: { force?: boolean },
  ) => Promise<FetchResult>;
}

type AppRef = { id: number; packageName: string; appName: string | null };

/** In-flight one-off fetches keyed by `${trackedAppId}:${source}` (concurrency coalescing). */
const inFlightFetches = new Map<string, Promise<FetchResult>>();

/**
 * Fire (or join) a coalesced force-fetch for one (app, source). A double-click,
 * an add-with-fetch overlapping the scheduled scan, or the REST endpoint and
 * the MCP tool firing together shouldn't launch two 100MB pulls: concurrent
 * triggers for the same key share one in-flight promise.
 */
export function coalescedFetch(
  apkTracker: RemoteFetcher,
  app: AppRef,
  source: RemoteApkSource,
): Promise<FetchResult> {
  const key = `${app.id}:${source.id}`;
  let pending = inFlightFetches.get(key);
  if (!pending) {
    // force: ignore the enabled flag + last-version skip for an explicit fetch.
    pending = apkTracker.checkRemoteSource(app, source, { force: true })
      .finally(() => inFlightFetches.delete(key));
    inFlightFetches.set(key, pending);
  }
  return pending;
}

/** Upsert the enabled flag on an app's app_sources row for a given source. */
export function setSourceEnabled(db: AppDatabase, trackedAppId: number, source: string, enabled: boolean): void {
  // Atomic upsert on the (tracked_app_id, source) unique key — a single
  // statement so a concurrent toggle + tracker seeding can't both see "no row"
  // and race into a duplicate-insert that violates the constraint.
  db.insert(appSources)
    .values({ trackedAppId, source, enabled, createdAt: new Date() })
    .onConflictDoUpdate({ target: [appSources.trackedAppId, appSources.source], set: { enabled } })
    .run();
}

/**
 * Apply a store selection. Enables/disables each named source on the app's
 * app_sources rows (unknown ids ignored — fail closed); then, when `fetch` is
 * set, kicks off a NON-blocking coalesced fetch for every enabled remote
 * source. A QQ APK can be 100MB, so we never block the caller: the version
 * populates via the apk:version-pulled WS event, and any fetch failure is
 * recorded on the app_sources row rather than failing the add.
 *
 * Returns the source ids a fetch was started for.
 */
export function applyTrackSources(
  db: AppDatabase,
  sourceRegistry: SourceRegistry | undefined,
  apkTracker: RemoteFetcher | undefined,
  app: AppRef,
  sources: unknown,
  fetch: boolean,
): string[] {
  if (!sourceRegistry) return [];
  if (sources && typeof sources === 'object') {
    for (const [sourceId, enabled] of Object.entries(sources as Record<string, unknown>)) {
      if (typeof enabled !== 'boolean') continue;
      if (!sourceRegistry.has(sourceId)) continue; // ignore unknown ids
      setSourceEnabled(db, app.id, sourceId, enabled);
    }
  }
  if (!fetch || !apkTracker) return [];
  const started: string[] = [];
  const rows = db.select().from(appSources).where(eq(appSources.trackedAppId, app.id)).all();
  for (const row of rows) {
    if (!row.enabled) continue;
    const source = sourceRegistry.get(row.source);
    if (!source) continue;
    coalescedFetch(apkTracker, app, source).catch(() => { /* recorded on the row */ });
    started.push(row.source);
  }
  return started;
}

export interface TrackAppInput {
  packageName: unknown;
  appName?: unknown;
  /** `{ playstore: true, qq: false }`; unknown ids and non-boolean values are ignored. */
  sources?: unknown;
  /** Only an explicit `true` starts a fetch. */
  fetch?: unknown;
  /**
   * Only an explicit `true` turns auto-analysis on. On an already-tracked app,
   * `undefined` leaves the setting alone and any other value turns it off.
   */
  autoAnalyse?: unknown;
}

export type TrackAppResult =
  | { ok: false; error: string }
  | {
    ok: true;
    created: boolean;
    app: typeof trackedApps.$inferSelect;
    fetchStarted: string[];
  };

export function trackApp(
  db: AppDatabase,
  deps: { sourceRegistry?: SourceRegistry; apkTracker?: RemoteFetcher },
  input: TrackAppInput,
): TrackAppResult {
  const { packageName, appName, sources } = input;

  if (!packageName || typeof packageName !== 'string') {
    return { ok: false, error: 'packageName is required' };
  }
  // Validate before persisting — this value becomes the DB-canonical id and
  // flows into cloud keys + the QQ request body.
  if (!isValidPackageName(packageName)) {
    return { ok: false, error: 'Invalid packageName' };
  }

  const fetchNow = input.fetch === true;
  // Whether to download and decompile each new version, or only record that
  // the version changed. Off unless asked for: migration 0098 split tracking
  // from analysis precisely so watching a version costs nothing.
  const autoAnalyse = input.autoAnalyse === true;
  const { sourceRegistry, apkTracker } = deps;

  const existing = db.select().from(trackedApps)
    .where(eq(trackedApps.packageName, packageName))
    .all()[0];

  if (existing) {
    // Re-adding a tracked app is how its stores are changed, so an explicit
    // autoAnalyse applies to it too. Absent means "leave it alone".
    let app = existing;
    if (input.autoAnalyse !== undefined) {
      db.update(trackedApps).set({ autoAnalyse })
        .where(eq(trackedApps.id, existing.id)).run();
      app = { ...existing, autoAnalyse };
    }
    if (sourceRegistry) ensureAppSources(db, existing.id, sourceRegistry);
    const fetchStarted = applyTrackSources(db, sourceRegistry, apkTracker,
      { id: existing.id, packageName: existing.packageName, appName: existing.appName }, sources, fetchNow);
    return { ok: true, created: false, app, fetchStarted };
  }

  db.insert(trackedApps)
    .values({
      packageName,
      appName: typeof appName === 'string' && appName ? appName : null,
      autoAnalyse,
      createdAt: new Date(),
    })
    .run();

  const inserted = db.select().from(trackedApps)
    .where(eq(trackedApps.packageName, packageName))
    .all()[0];

  // Seed per-source rows (Play Store on by default, QQ opt-in) so the app can
  // be fetched remotely with no device attached, then apply the explicit
  // selection + optional immediate fetch.
  if (sourceRegistry) ensureAppSources(db, inserted.id, sourceRegistry);
  const fetchStarted = applyTrackSources(db, sourceRegistry, apkTracker,
    { id: inserted.id, packageName: inserted.packageName, appName: inserted.appName }, sources, fetchNow);

  return { ok: true, created: true, app: inserted, fetchStarted };
}
