'use client';

import React from 'react';

interface ShortcutGroup {
  title: string;
  items: Array<{ label: string; keys: string[] }>;
}

const SHORTCUT_GROUPS: ReadonlyArray<ShortcutGroup> = [
  {
    title: 'Messaging & Chat',
    items: [
      { label: 'Send message', keys: ['Enter'] },
      { label: 'New line in message input', keys: ['Shift', 'Enter'] },
      { label: 'Clear reply quote / cancel edit', keys: ['Esc'] },
    ],
  },
  {
    title: 'Navigation',
    items: [
      { label: 'Quick Channel Search', keys: ['Ctrl', 'K'] },
      { label: 'Switch Next / Previous Channel', keys: ['Alt', '↑ / ↓'] },
    ],
  },
  {
    title: 'General',
    items: [
      { label: 'View Keyboard Shortcuts', keys: ['Ctrl', '/'] },
      { label: 'Toggle Presence Status', keys: ['Ctrl', 'P'] },
    ],
  },
];

export const ShortcutsSettingsSection: React.FC = () => (
  <div>
    <h2 className="settings-section-title">Keyboard Shortcuts</h2>
    <p className="settings-section-desc">
      Boost your productivity with these built-in DropTalk keyboard shortcuts.
    </p>

    <div className="shortcuts-grid">
      {SHORTCUT_GROUPS.map((group) => (
        <div key={group.title} className="shortcut-category">
          <h3>{group.title}</h3>
          {group.items.map((item) => (
            <div key={item.label} className="shortcut-row">
              <span>{item.label}</span>
              {item.keys.length === 1 ? (
                <kbd>{item.keys[0]}</kbd>
              ) : (
                <div className="kbd-group">
                  {item.keys.map((key, idx) => (
                    <React.Fragment key={key}>
                      {idx > 0 && ' + '}
                      <kbd>{key}</kbd>
                    </React.Fragment>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      ))}
    </div>
  </div>
);

export default ShortcutsSettingsSection;
