import { registerEndpoint } from './api-service';
import { mayStartAiRun } from '../auth/request-caller';
import type { AppDatabase } from '../db/index';
import type { ApkDiffEngine } from '../services/apk-diff-engine';

export function registerApkDiffEndpoints(db: AppDatabase, diffEngine: ApkDiffEngine): void {
  /** GET /v1/apps/diff/:versionId — get the diff report for an APK version */
  registerEndpoint('GET', '/v1/apps/diff/:versionId', async (req, res) => {
    const versionId = parseInt(req.params.versionId, 10);
    if (isNaN(versionId)) {
      res.status(400).json({ error: 'Invalid versionId' });
      return;
    }
    const report = diffEngine.getDiffReport(versionId);
    res.json({ success: true, report });
  }, { requires: ['core.apk:read'] });

  /** POST /v1/apps/diff/:versionId/run — trigger or rerun diff analysis */
  registerEndpoint('POST', '/v1/apps/diff/:versionId/run', async (req, res) => {
    const versionId = parseInt(req.params.versionId, 10);
    if (isNaN(versionId)) {
      res.status(400).json({ error: 'Invalid versionId' });
      return;
    }
    // The diff itself needs only core.apk:manage. The AI summary that follows
    // is a paid AI run, and starting one takes what ai-review takes
    // (mayStartAiRun), so a narrower token gets the structural diff without it.
    const allowAiSummary = mayStartAiRun((req as any).authUser);
    const result = diffEngine.triggerDiffManual(versionId, { allowAiSummary });
    res.json({
      success: true,
      ...result,
      ...(result.started && !allowAiSummary
        ? { aiSummarySkipped: 'This caller may not start an AI run, so the AI summary will not run.' }
        : {}),
    });
  }, { requires: ['core.apk:manage'] });
}
