import type { RouteToolSpec } from '../dispatch';
import { isValidPackageName } from '../../../utils/validators';

/**
 * APK lifecycle tools: move APKs between DarkRide and a device, follow and
 * control analysis jobs, start an AI review, and find or start a version diff.
 */

const ERROR_TEXT_LIMIT = 500;
const AI_SUMMARY_LIMIT = 8_000;
const LIST_PREVIEW_LIMIT = 50;

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function clip(v: unknown, limit: number): unknown {
  if (typeof v !== 'string' || v.length <= limit) return v;
  return `${v.slice(0, limit)} [truncated: ${v.length} characters]`;
}

function positiveInt(name: string, v: unknown): number {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return n;
}

/** Keep every job field; cut a long worker error. */
function shapeJob(job: unknown): Record<string, unknown> {
  const j = obj(job);
  return { ...j, error: clip(j.error ?? null, ERROR_TEXT_LIMIT) };
}

/** An `{ added, removed }` pair, cut to a preview with totals. */
function shapeAddedRemoved(v: unknown): Record<string, unknown> {
  const o = obj(v);
  const added = Array.isArray(o.added) ? o.added : [];
  const removed = Array.isArray(o.removed) ? o.removed : [];
  const out: Record<string, unknown> = {
    addedCount: added.length,
    removedCount: removed.length,
    added: added.slice(0, LIST_PREVIEW_LIMIT),
    removed: removed.slice(0, LIST_PREVIEW_LIMIT),
  };
  if (added.length > LIST_PREVIEW_LIMIT || removed.length > LIST_PREVIEW_LIMIT) out.listsTruncated = true;
  return out;
}

/** GET /v1/apps/diff/:versionId answers `{ success, report }` (no `data`), so this gets the whole body. */
function shapeDiffReport(body: unknown): unknown {
  const report = obj(body).report;
  if (!report || typeof report !== 'object') {
    return {
      reportId: null,
      report: null,
      note: 'No diff report exists for this version yet. Start one with start_apk_diff.',
    };
  }
  const r = obj(report);
  const d = r.diffResult ? obj(r.diffResult) : null;
  return {
    reportId: r.id,
    newVersionId: r.apkVersionId,
    oldVersionId: r.compareVersionId,
    status: r.status,
    error: clip(r.error ?? null, ERROR_TEXT_LIMIT),
    createdAt: r.createdAt,
    completedAt: r.completedAt,
    aiSummary: clip(r.aiSummary ?? null, AI_SUMMARY_LIMIT),
    summary: d
      ? {
          newVersionName: d.newVersionName,
          oldVersionName: d.oldVersionName,
          newFileSize: d.newFileSize,
          oldFileSize: d.oldFileSize,
          minSdk: d.minSdk,
          targetSdk: d.targetSdk,
          frameworkChanges: d.frameworkChanges,
          findings: d.findings,
          files: d.files,
          permissions: shapeAddedRemoved(d.permissions),
          activities: shapeAddedRemoved(d.activities),
          services: shapeAddedRemoved(d.services),
          receivers: shapeAddedRemoved(d.receivers),
          providers: shapeAddedRemoved(d.providers),
          libraries: shapeAddedRemoved(d.libraries),
        }
      : null,
  };
}

const VERSION_ID = {
  type: 'number',
  description: 'APK version id: versionId from get_app_versions or pull_apk_from_device.',
} as const;

const NEWER_VERSION_ID = {
  type: 'number',
  description: 'The NEWER APK version id, from get_app_versions. It is compared with an earlier version of the same app.',
} as const;

export const APK_TOOLS: readonly RouteToolSpec[] = [
  {
    name: 'install_apk_version',
    description:
      'Install a stored APK version onto an Android device with adb install -r (split APKs use install-multiple). ' +
      'deviceId comes from list_devices; versionId from get_app_versions. The device must be reachable over adb. ' +
      'If the APK is not on local disk it is fetched from cloud storage first, so this can take a few minutes. ' +
      'Returns { packageName, versionCode } on success. A downgrade or a signature mismatch fails with the adb ' +
      'reason (e.g. INSTALL_FAILED_VERSION_DOWNGRADE); uninstall the app first in that case.',
    method: 'POST',
    route: '/v1/apps/install/:deviceId',
    requiredScope: 'core.apk:manage',
    context: ['apk-analysis', 'devices'],
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string', description: 'adb serial of the target device, from list_devices.' },
        versionId: VERSION_ID,
      },
      required: ['deviceId', 'versionId'],
    },
    bodyFrom: (a) => ({ apkVersionId: positiveInt('versionId', a.versionId) }),
    mutates: true,
    // The route allows adb install 120s, after a possible cloud download.
    timeoutMs: 180_000,
    onTimeout:
      'Check whether it landed with list_device_apps for that device: the package and its version should be listed.',
  },
  {
    name: 'pull_apk_from_device',
    description:
      "Copy an installed app's APK (every split) off an Android device into DarkRide storage. deviceId comes from " +
      'list_devices; packageName is the reverse-DNS id (e.g. com.example.app), from list_device_apps. The app is ' +
      'added to tracked apps if it is not tracked yet. Returns the stored version: versionId, trackedAppId, ' +
      'versionCode, versionName, fileSize. If that versionCode was already stored, the existing version is returned ' +
      'and nothing is copied. A newly stored version is queued for analysis automatically: follow it with ' +
      'get_apk_analysis_status(versionId), or call trigger_apk_analysis(versionId) to run it again. Large apps take minutes.',
    method: 'POST',
    route: '/v1/device/pull-apk/:deviceId',
    requiredScope: 'core.apk:manage',
    context: ['apk-analysis', 'devices'],
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string', description: 'adb serial of the source device, from list_devices.' },
        packageName: {
          type: 'string',
          description: 'Reverse-DNS package name of the installed app, e.g. com.example.app.',
          pattern: '^[a-zA-Z][a-zA-Z0-9_.]*$',
        },
      },
      required: ['deviceId', 'packageName'],
    },
    bodyFrom: (a) => {
      // The route checks this too; refusing here gives the model a clearer message before any device call.
      if (typeof a.packageName !== 'string' || !isValidPackageName(a.packageName)) {
        throw new Error('packageName must be a reverse-DNS package name such as com.example.app');
      }
      return { packageName: a.packageName };
    },
    shape: (data) => {
      const v = obj(data);
      return {
        versionId: v.id,
        trackedAppId: v.trackedAppId,
        versionCode: v.versionCode,
        versionName: v.versionName,
        fileSize: v.fileSize,
        source: v.source,
        downloadedAt: v.downloadedAt,
      };
    },
    mutates: true,
    // adb pull of a large split APK set over USB or Wi-Fi.
    timeoutMs: 300_000,
    onTimeout:
      'Call get_app_versions with the packageName and wait for the device version to appear; it is then queued for analysis.',
  },
  {
    name: 'get_apk_analysis_status',
    description:
      'Latest analysis job for an APK version: { id (the jobId), apkVersionId, status pending|running|completed|failed, ' +
      'stage (metadata, decompiling, storing, scanning, done), error, createdAt, startedAt, completedAt, aiRunning }. ' +
      'aiRunning is true while the AI review of the version is still running. Returns { job: null } when the ' +
      'version has never been analysed; start one with trigger_apk_analysis. Poll this after trigger_apk_analysis, ' +
      'pull_apk_from_device or start_apk_ai_review.',
    method: 'GET',
    route: '/v1/apps/analysis-status/:versionId',
    requiredScope: 'core.apk:read',
    context: ['apk-analysis'],
    inputSchema: {
      type: 'object',
      properties: { versionId: VERSION_ID },
      required: ['versionId'],
    },
    shape: (data) =>
      data && typeof data === 'object'
        ? shapeJob(data)
        : { job: null, note: 'This version has never been analysed. Start one with trigger_apk_analysis.' },
    mutates: false,
  },
  {
    name: 'list_recent_analysis_jobs',
    description:
      'Recent APK analysis jobs across all tracked apps, newest first (the route looks at the latest 50). Each has ' +
      'id (the jobId), apkVersionId, status, stage, error, timestamps, trackedAppId, packageName, appName, ' +
      'versionCode and versionName. Use it to see what is queued or running, or to find a jobId for ' +
      'cancel_apk_analysis_job. Filter by status and cap with limit.',
    method: 'GET',
    route: '/v1/apps/analysis-jobs/recent',
    requiredScope: 'core.apk:read',
    context: ['dashboard', 'apk-analysis'],
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['pending', 'running', 'completed', 'failed'],
          description: 'Only jobs in this status.',
        },
        limit: { type: 'number', description: 'Most jobs to return, 1 to 50. Default 20.' },
      },
    },
    shape: (data, args) => {
      const jobs = Array.isArray(data) ? data : [];
      const status = typeof args.status === 'string' ? args.status : undefined;
      const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 20;
      const limit = Math.min(50, Math.max(1, rawLimit));
      const matching = status ? jobs.filter((j) => obj(j).status === status) : jobs;
      return { total: matching.length, jobs: matching.slice(0, limit).map(shapeJob) };
    },
    mutates: false,
  },
  {
    name: 'cancel_apk_analysis_job',
    description:
      'Cancel a pending or running APK analysis job. jobId is returned by trigger_apk_analysis, and is the id field ' +
      'of get_apk_analysis_status and list_recent_analysis_jobs. A running job has its worker killed; the job is ' +
      'marked failed with "Cancelled by user". Fails with 409 when the job already completed or failed. ' +
      'It does not stop an AI review that is already running.',
    method: 'POST',
    route: '/v1/apps/analysis-jobs/:jobId/cancel',
    requiredScope: 'core.apk:manage',
    context: ['apk-analysis'],
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'number', description: 'Analysis job id, from trigger_apk_analysis or get_apk_analysis_status.' },
      },
      required: ['jobId'],
    },
    shape: (_data, args) => ({ cancelled: true, jobId: args.jobId }),
    mutates: true,
    // Policy: cancelling your own job / a read-only lookup does not ask (see the confirmation policy test).
    requiresConfirmation: false,
  },
  {
    name: 'start_apk_ai_review',
    description:
      'Start an AI agent review of an analysed APK version. It runs in the background on the AI provider configured ' +
      "on this DarkRide host, acting as your user with your account's full scopes, for at most 50 agent turns, and " +
      "spends that provider's tokens. It writes its findings into the version's analysis notes. The version needs a completed analysis " +
      '(get_apk_analysis_status). An API or OAuth token also needs core.admin:* to start an AI run; without it the ' +
      'route answers 403. Fails with 409 when no AI provider is configured or a review is already running for the ' +
      'version. Returns { started: true }; watch aiRunning in get_apk_analysis_status, then read the result with ' +
      'read_analysis_notes.',
    method: 'POST',
    route: '/v1/apps/analysis/:versionId/ai-review',
    requiredScope: 'core.apk:manage',
    context: ['apk-analysis'],
    inputSchema: {
      type: 'object',
      properties: { versionId: VERSION_ID },
      required: ['versionId'],
    },
    shape: (_data, args) => ({ started: true, versionId: args.versionId }),
    mutates: true,
  },
  {
    name: 'get_apk_diff_report',
    description:
      'Find the latest diff report for an APK version (comparing it with an earlier version of the same app). ' +
      'Returns reportId, which get_diff_overview, get_diff_new_findings, get_diff_resolved_findings, ' +
      'get_diff_changed_files and get_diff_file_comparison take, plus newVersionId, oldVersionId, status ' +
      '(in_progress, completed, failed), error, the AI summary when one was written, and a short summary of the ' +
      'structural diff (component and permission lists cut to 50 each; get_diff_overview has the full diff). ' +
      'Returns reportId: null when no diff exists yet; start one with start_apk_diff.',
    method: 'GET',
    route: '/v1/apps/diff/:versionId',
    requiredScope: 'core.apk:read',
    context: ['apk-analysis', 'apk-diff'],
    inputSchema: {
      type: 'object',
      properties: { versionId: NEWER_VERSION_ID },
      required: ['versionId'],
    },
    shape: (data) => shapeDiffReport(data),
    mutates: false,
  },
  {
    name: 'start_apk_diff',
    description:
      'Start (or re-run) the diff of an APK version against the most recent earlier version of the same app that ' +
      'has a completed analysis; both versions need completed analyses (trigger_apk_analysis). Returns ' +
      '{ started, reason, reportId, compareVersionId }: started is false with a reason when a diff is already ' +
      'running (reportId then names that run) or no earlier analysed version exists (no reportId). Watch status ' +
      'go from in_progress to completed with get_apk_diff_report(versionId). If the host has diff AI summaries switched on, an AI summary then ' +
      "runs on the host's configured AI provider, but only for a caller that may start AI runs (core.admin:*); " +
      'for any other caller the result carries aiSummarySkipped and only the structural diff runs.',
    method: 'POST',
    route: '/v1/apps/diff/:versionId/run',
    requiredScope: 'core.apk:manage',
    context: ['apk-analysis', 'apk-diff'],
    inputSchema: {
      type: 'object',
      properties: { versionId: NEWER_VERSION_ID },
      required: ['versionId'],
    },
    shape: (data) => {
      const d = obj(data);
      const started = d.started === true;
      return {
        started,
        ...(d.reason ? { reason: d.reason } : {}),
        ...(typeof d.reportId === 'number' ? { reportId: d.reportId } : {}),
        ...(typeof d.compareVersionId === 'number' ? { compareVersionId: d.compareVersionId } : {}),
        ...(d.aiSummarySkipped ? { aiSummarySkipped: d.aiSummarySkipped } : {}),
        next: started
          ? 'Call get_apk_diff_report with this versionId to watch status.'
          : typeof d.reportId === 'number'
            ? 'A diff is already running: call get_apk_diff_report with this versionId to watch it.'
            : 'Nothing was started.',
      };
    },
    mutates: true,
  },
];
