import React, { useContext, useEffect, useState } from 'react';
import { NavLink } from 'react-router-dom';
import { usePluginRegistrySnapshot, AuthContext } from '@darkrideapp/plugin-sdk/react';
import { RestartConfirmModal } from './RestartConfirmModal';
import { AdbProxyPendingBadge } from './AdbProxyPendingBadge';

interface SidebarItem {
  label: string;
  path: string;
  badge?: React.ReactNode;
}

const GENERAL: SidebarItem[] = [
  { label: 'Notifications', path: '/ui/settings/notifications' },
  { label: 'Integrations', path: '/ui/settings/integrations' },
  { label: 'AI', path: '/ui/settings/ai' },
  { label: 'APK Analysis', path: '/ui/settings/analysis' },
  { label: 'Cloud Storage', path: '/ui/settings/cloud-storage' },
  { label: 'Traffic', path: '/ui/settings/traffic' },
  { label: 'iOS', path: '/ui/settings/ios' },
];

// Installing, updating and enabling plugins happens in the Plugins workspace
// (top-level nav). Settings keeps each plugin's own settings page, plus a way back.
const PLUGINS_STATIC: SidebarItem[] = [
  { label: 'Manage plugins', path: '/ui/plugins' },
];

const ADVANCED: SidebarItem[] = [
  { label: 'Proxies', path: '/ui/settings/proxies' },
  { label: 'ADB Proxy', path: '/ui/settings/adb-proxy' },
  { label: 'Credentials', path: '/ui/settings/credentials' },
  { label: 'Jobs', path: '/ui/settings/jobs' },
  { label: 'MCP Server', path: '/ui/settings/mcp' },
  { label: 'Utilities', path: '/ui/settings/utils' },
  { label: 'SDK Catalog', path: '/ui/settings/sdk-catalog' },
];

const ABOUT: SidebarItem[] = [
  { label: 'Changelog', path: '/ui/settings/changelog' },
];

const RESTART_SCOPE = 'core.plugins:manage';

function Group({ label, items }: { label: string; items: SidebarItem[] }) {
  if (items.length === 0) return null;
  return (
    <div className="settings-sidebar-group">
      <div className="settings-sidebar-group-label">{label}</div>
      {items.map(item => (
        <NavLink
          key={item.path}
          to={item.path}
          className={({ isActive }) => `settings-sidebar-link${isActive ? ' active' : ''}`}
        >
          {item.label}
          {item.badge}
        </NavLink>
      ))}
    </div>
  );
}

export function SettingsSidebar() {
  const auth = useContext(AuthContext);
  const pluginSettings = usePluginRegistrySnapshot(r =>
    r.isDisabledLoaded() ? r.getSettings() : []
  );
  const legacyTabs = usePluginRegistrySnapshot(r =>
    r.getRawSlotContributions('core:settings:tabs') as Array<{ plugin: string; label?: string; path?: string }>,
  );
  const [showRestartModal, setShowRestartModal] = useState(false);

  useEffect(() => {
    if (legacyTabs.length > 0) {
      console.warn(
        '[plugin-sdk] core:settings:tabs slot is deprecated. ' +
        'Use pluginRegistry.registerSettings() instead. ' +
        `Affected plugins: ${[...new Set(legacyTabs.map(c => c.plugin))].join(', ')}`,
      );
    }
  }, [legacyTabs.length]);

  const pluginsItems: SidebarItem[] = [
    ...PLUGINS_STATIC,
    ...pluginSettings.map(s => ({
      label: s.label,
      path: `/ui/settings/plugins/${s.pluginName}/settings`,
    })),
    ...legacyTabs
      .filter((c): c is typeof c & { label: string; path: string } =>
        typeof c.label === 'string' && typeof c.path === 'string',
      )
      .map(c => ({
        label: c.label,
        path: c.path,
      })),
  ];

  const canRestart = auth?.hasScope?.(RESTART_SCOPE) ?? false;
  const canSeeAdbProxy = auth?.hasScope?.('core.adb-proxy:read') ?? false;
  const advancedItems = ADVANCED.map((item) =>
    item.path === '/ui/settings/adb-proxy' && canSeeAdbProxy ? { ...item, badge: <AdbProxyPendingBadge /> } : item,
  );

  return (
    <aside className="settings-sidebar">
      <Group label="General" items={GENERAL} />
      <Group label="Plugins" items={pluginsItems} />
      <Group label="Advanced" items={advancedItems} />
      <Group label="About" items={ABOUT} />
      {canRestart && (
        <div className="settings-sidebar-group">
          <div className="settings-sidebar-group-label">System</div>
          <button
            type="button"
            className="settings-sidebar-link settings-sidebar-action"
            onClick={() => setShowRestartModal(true)}
          >
            Restart Server
          </button>
        </div>
      )}
      {showRestartModal && (
        <RestartConfirmModal onClose={() => setShowRestartModal(false)} />
      )}
    </aside>
  );
}
