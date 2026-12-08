import { registerEndpoint } from './api-service';
import type { AppDatabase } from '../db/index';
import {
  listEndpoints,
  getEndpoint,
  deleteEndpoint,
  clearEndpoints as clearAllEndpoints,
  assignGroup,
  getEndpointSessionsRaw,
  listGroups,
  createGroup,
  groupExists,
  updateGroup,
  deleteGroup,
  assignHostnameToGroup,
  listHostnames,
  listGroupPatterns,
  withPatternStatus,
  addGroupPattern,
  removeGroupPattern,
  applyGroupPatterns,
  compilePattern,
  getEndpointResponseBodies,
  storeResponseSpec,
} from '../services/api-catalogue';
import { inferResponseSpec } from '../services/response-spec-inferrer';

/** A route param or body value as a positive integer id, or null. */
function positiveId(value: unknown): number | null {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
}

/** A group id from the URL that names an existing group; answers 400 or 404 itself and returns null otherwise. */
function existingGroupId(db: AppDatabase, raw: string, res: any): number | null {
  const id = positiveId(raw);
  if (id === null) {
    res.status(400).json({ success: false, error: 'Invalid group id' });
    return null;
  }
  if (!groupExists(db, id)) {
    res.status(404).json({ success: false, error: 'Group not found' });
    return null;
  }
  return id;
}

export function registerApiCatalogueEndpoints(db: AppDatabase): void {
  // GET /v1/api-catalogue/endpoints — list with filters
  registerEndpoint('GET', '/v1/api-catalogue/endpoints', (req, res) => {
    const filters = {
      method: req.query.method as string | undefined,
      hostname: req.query.hostname as string | undefined,
      pathPattern: req.query.pathPattern as string | undefined,
      groupId: req.query.groupId === 'ungrouped' ? 'ungrouped' as const
        : req.query.groupId ? parseInt(req.query.groupId as string, 10) : undefined,
      sessionId: req.query.sessionId ? parseInt(req.query.sessionId as string, 10) : undefined,
      statusCode: req.query.statusCode ? parseInt(req.query.statusCode as string, 10) : undefined,
      from: req.query.from ? parseInt(req.query.from as string, 10) : undefined,
      to: req.query.to ? parseInt(req.query.to as string, 10) : undefined,
      bodySearch: req.query.bodySearch as string | undefined,
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : undefined,
      offset: req.query.offset ? parseInt(req.query.offset as string, 10) : undefined,
    };

    const result = listEndpoints(db, filters);
    res.json({ data: result });
  }, { requires: ['core.traffic:read'] });

  // GET /v1/api-catalogue/endpoints/:id — detail
  registerEndpoint('GET', '/v1/api-catalogue/endpoints/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid endpoint id' });
      return;
    }
    const endpoint = getEndpoint(db, id);
    if (!endpoint) {
      res.status(404).json({ success: false, error: 'Endpoint not found' });
      return;
    }
    res.json({ success: true, data: endpoint });
  }, { requires: ['core.traffic:read'] });

  // DELETE /v1/api-catalogue/endpoints/:id — delete one
  registerEndpoint('DELETE', '/v1/api-catalogue/endpoints/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid endpoint id' });
      return;
    }
    if (deleteEndpoint(db, id)) {
      res.json({ success: true });
    } else {
      res.status(404).json({ success: false, error: 'Endpoint not found' });
    }
  }, { requires: ['core.traffic:manage'] });

  // DELETE /v1/api-catalogue/endpoints — clear all
  registerEndpoint('DELETE', '/v1/api-catalogue/endpoints', (_req, res) => {
    clearAllEndpoints(db);
    res.json({ success: true });
  }, { requires: ['core.traffic:manage'] });

  // PATCH /v1/api-catalogue/endpoints/:id — assign/unassign group
  registerEndpoint('PATCH', '/v1/api-catalogue/endpoints/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid endpoint id' });
      return;
    }
    // null or a missing groupId ungroups the endpoint; anything else must name an existing group.
    const rawGroupId = req.body?.groupId ?? null;
    let groupId: number | null = null;
    if (rawGroupId !== null) {
      groupId = positiveId(rawGroupId);
      if (groupId === null) {
        res.status(400).json({ success: false, error: 'groupId must be a positive integer or null' });
        return;
      }
      if (!groupExists(db, groupId)) {
        res.status(404).json({ success: false, error: 'Group not found' });
        return;
      }
    }
    if (assignGroup(db, id, groupId)) {
      res.json({ success: true });
    } else {
      res.status(404).json({ success: false, error: 'Endpoint not found' });
    }
  }, { requires: ['core.traffic:manage'] });

  // GET /v1/api-catalogue/endpoints/:id/sessions — sessions for endpoint
  registerEndpoint('GET', '/v1/api-catalogue/endpoints/:id/sessions', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid endpoint id' });
      return;
    }
    const sessions = getEndpointSessionsRaw(db, id);
    res.json({ success: true, data: sessions });
  }, { requires: ['core.traffic:read'] });

  // POST /v1/api-catalogue/endpoints/:id/infer-spec — infer response schema from captured traffic
  registerEndpoint('POST', '/v1/api-catalogue/endpoints/:id/infer-spec', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid endpoint id' });
      return;
    }
    const endpoint = getEndpoint(db, id);
    if (!endpoint) {
      res.status(404).json({ success: false, error: 'Endpoint not found' });
      return;
    }
    const bodies = getEndpointResponseBodies(db, id);
    const spec = inferResponseSpec(bodies);
    storeResponseSpec(db, id, spec);
    res.json({ success: true, data: { spec, responseCount: bodies.length } });
  }, { requires: ['core.traffic:manage'] });

  // GET /v1/api-catalogue/groups — list groups
  registerEndpoint('GET', '/v1/api-catalogue/groups', (_req, res) => {
    const groups = listGroups(db);
    res.json({ success: true, data: groups });
  }, { requires: ['core.traffic:read'] });

  // POST /v1/api-catalogue/groups — create group
  registerEndpoint('POST', '/v1/api-catalogue/groups', (req, res) => {
    const { name, description, notes } = req.body;
    if (typeof name !== 'string' || name.trim() === '') {
      res.status(400).json({ success: false, error: 'name is required' });
      return;
    }
    try {
      const group = createGroup(db, name.trim(), description, notes);
      res.status(201).json({ success: true, data: group });
    } catch (err: any) {
      if (err.message?.includes('UNIQUE constraint')) {
        res.status(409).json({ success: false, error: 'Group name already exists' });
      } else {
        throw err;
      }
    }
  }, { requires: ['core.traffic:manage'] });

  // PUT /v1/api-catalogue/groups/:id — update group
  registerEndpoint('PUT', '/v1/api-catalogue/groups/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid group id' });
      return;
    }
    const { name, description, notes } = req.body ?? {};
    if (name === undefined && description === undefined && notes === undefined) {
      res.status(400).json({ success: false, error: 'Nothing to update: give name, description or notes' });
      return;
    }
    if (name !== undefined && (typeof name !== 'string' || name.trim() === '')) {
      res.status(400).json({ success: false, error: 'name must be a non-empty string' });
      return;
    }
    try {
      if (updateGroup(db, id, { name: name?.trim(), description, notes })) {
        res.json({ success: true });
      } else {
        res.status(404).json({ success: false, error: 'Group not found' });
      }
    } catch (err: any) {
      if (err.message?.includes('UNIQUE constraint')) {
        res.status(409).json({ success: false, error: 'Group name already exists' });
      } else {
        throw err;
      }
    }
  }, { requires: ['core.traffic:manage'] });

  // DELETE /v1/api-catalogue/groups/:id — delete group
  registerEndpoint('DELETE', '/v1/api-catalogue/groups/:id', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid group id' });
      return;
    }
    if (deleteGroup(db, id)) {
      res.json({ success: true });
    } else {
      res.status(404).json({ success: false, error: 'Group not found' });
    }
  }, { requires: ['core.traffic:manage'] });

  // POST /v1/api-catalogue/groups/:id/assign-hostname — bulk assign hostname
  registerEndpoint('POST', '/v1/api-catalogue/groups/:id/assign-hostname', (req, res) => {
    const id = existingGroupId(db, req.params.id, res);
    if (id === null) return;
    const { hostname } = req.body;
    if (!hostname || typeof hostname !== 'string') {
      res.status(400).json({ success: false, error: 'hostname is required' });
      return;
    }
    const count = assignHostnameToGroup(db, hostname, id);
    res.json({ success: true, count });
  }, { requires: ['core.traffic:manage'] });

  // GET /v1/api-catalogue/groups/:id/patterns — list patterns
  registerEndpoint('GET', '/v1/api-catalogue/groups/:id/patterns', (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      res.status(400).json({ success: false, error: 'Invalid group id' });
      return;
    }
    const patterns = listGroupPatterns(db, id).map(withPatternStatus);
    res.json({ success: true, data: patterns });
  }, { requires: ['core.traffic:read'] });

  // POST /v1/api-catalogue/groups/:id/patterns — add pattern
  registerEndpoint('POST', '/v1/api-catalogue/groups/:id/patterns', (req, res) => {
    const id = existingGroupId(db, req.params.id, res);
    if (id === null) return;
    const { pattern, patternType = 'exact' } = req.body;
    if (typeof pattern !== 'string' || pattern.trim() === '') {
      res.status(400).json({ success: false, error: 'pattern is required' });
      return;
    }
    if (!['exact', 'wildcard', 'regex'].includes(patternType)) {
      res.status(400).json({ success: false, error: 'patternType must be exact, wildcard, or regex' });
      return;
    }
    // Compile exactly what is stored, on the same engine (RE2) that ingest uses.
    const trimmed = pattern.trim();
    try {
      compilePattern(trimmed, patternType);
    } catch (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : 'Invalid pattern' });
      return;
    }
    try {
      const result = addGroupPattern(db, id, trimmed, patternType);
      res.status(201).json({ success: true, data: result });
    } catch (err: any) {
      if (err.message?.includes('UNIQUE constraint')) {
        res.status(409).json({ success: false, error: 'Pattern already exists for this group' });
      } else {
        throw err;
      }
    }
  }, { requires: ['core.traffic:manage'] });

  // DELETE /v1/api-catalogue/groups/:id/patterns/:patternId — remove pattern
  registerEndpoint('DELETE', '/v1/api-catalogue/groups/:id/patterns/:patternId', (req, res) => {
    const groupId = parseInt(req.params.id, 10);
    const patternId = parseInt(req.params.patternId, 10);
    if (isNaN(groupId) || isNaN(patternId)) {
      res.status(400).json({ success: false, error: 'Invalid group or pattern id' });
      return;
    }
    // Scoped to the group in the URL, so a stale or wrong group id cannot delete another group's pattern.
    if (removeGroupPattern(db, patternId, groupId)) {
      res.json({ success: true });
    } else {
      res.status(404).json({ success: false, error: 'Pattern not found' });
    }
  }, { requires: ['core.traffic:manage'] });

  // POST /v1/api-catalogue/groups/:id/apply-patterns — bulk apply patterns
  registerEndpoint('POST', '/v1/api-catalogue/groups/:id/apply-patterns', (req, res) => {
    const id = existingGroupId(db, req.params.id, res);
    if (id === null) return;
    const count = applyGroupPatterns(db, id);
    res.json({ success: true, count });
  }, { requires: ['core.traffic:manage'] });

  // GET /v1/api-catalogue/hostnames — distinct hostnames
  registerEndpoint('GET', '/v1/api-catalogue/hostnames', (_req, res) => {
    const hostnames = listHostnames(db);
    res.json({ success: true, data: hostnames });
  }, { requires: ['core.traffic:read'] });
}
