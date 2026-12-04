import { useState, useEffect } from 'react';
import type { Room } from '../../../types';

interface QuickSwitcherModalProps {
  isOpen?: boolean;
  onClose?: () => void;
  rooms?: Room[];
  conversations?: Room[];
  onSelectChannel?: (room: Room) => void;
  onSelectRoom?: (room: Room) => void;
  onSelectDM?: (dm: Room) => void;
}

type SwitcherEntry =
  | { type: 'channel'; item: Room; id: string; name: string }
  | { type: 'dm'; item: Room; id: string; name: string };

export default function QuickSwitcherModal({
  isOpen = true,
  onClose,
  rooms = [],
  conversations = [],
  onSelectChannel,
  onSelectRoom,
  onSelectDM,
}: QuickSwitcherModalProps) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    if (!isOpen) return;
    function handleGlobalKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose?.();
      }
    }
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const q = query.toLowerCase();
  const filteredChannels = rooms.filter((r) => !r.isDM && r.name.toLowerCase().includes(q));
  const filteredDMs = conversations.filter((c) => c.partner?.username?.toLowerCase().includes(q));

  const allItems: SwitcherEntry[] = [
    ...filteredChannels.map((c) => ({ type: 'channel' as const, item: c, id: `c-${c.id}`, name: `#${c.name}` })),
    ...filteredDMs.map((d) => ({ type: 'dm' as const, item: d, id: `d-${d.id}`, name: `@${d.partner?.username}` })),
  ];

  function selectEntry(target: SwitcherEntry) {
    if (target.type === 'channel') (onSelectChannel || onSelectRoom)?.(target.item);
    else onSelectDM?.(target.item);
    onClose?.();
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose?.();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((i) => (i + 1) % (allItems.length || 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((i) => (i - 1 + allItems.length) % (allItems.length || 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (allItems[selectedIndex]) {
        selectEntry(allItems[selectedIndex]);
      }
    }
  }

  return (
    <div
      className="modal-backdrop"
      onClick={onClose}
      onTouchEnd={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Quick Switcher"
    >
      <div className="modal-card quick-switcher-modal" onClick={(e) => e.stopPropagation()}>
        <div className="quick-switcher-input-box">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            type="text"
            placeholder="Type a channel or user name to jump... (Ctrl + K)"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setSelectedIndex(0); }}
            onKeyDown={handleKeyDown}
            autoFocus
          />
          <span className="shortcut-kbd" onClick={onClose} style={{ cursor: 'pointer' }}>ESC to close</span>
        </div>

        <div className="quick-switcher-results">
          {allItems.length === 0 ? (
            <div className="quick-switcher-empty">No matching channels or conversations found</div>
          ) : (
            allItems.map((item, idx) => (
              <div
                key={item.id}
                className={`quick-switcher-item ${idx === selectedIndex ? 'selected' : ''}`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => selectEntry(item)}
              >
                <span className="quick-switcher-type-icon">{item.type === 'channel' ? '#' : '@'}</span>
                <span className="quick-switcher-name">{item.name}</span>
                {idx === selectedIndex && <span className="quick-switcher-hint">Enter ↵</span>}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
