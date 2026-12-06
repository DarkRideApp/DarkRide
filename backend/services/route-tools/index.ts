import type { RouteToolSpec } from './dispatch';
import { REPLAY_TOOLS } from './specs/replay';
import { INTERCEPT_TOOLS } from './specs/intercept';
import { APK_TOOLS } from './specs/apk';
import { CATALOGUE_TOOLS } from './specs/catalogue';
import { DEVICE_TOOLS } from './specs/device';
import { TRAFFIC_TOOLS } from './specs/traffic';

export { registerRouteTools, runRouteTool, type RouteToolSpec } from './dispatch';

/** Every route-backed MCP tool. Order is the order MCP clients list them in. */
export const ROUTE_TOOL_SPECS: readonly RouteToolSpec[] = [
  ...REPLAY_TOOLS,
  ...INTERCEPT_TOOLS,
  ...APK_TOOLS,
  ...CATALOGUE_TOOLS,
  ...DEVICE_TOOLS,
  ...TRAFFIC_TOOLS,
];
