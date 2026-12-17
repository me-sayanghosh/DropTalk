'use client';

import React, { useState, useEffect } from 'react';
import { useParams } from 'next/navigation';
import { AnimatePresence, motion } from 'framer-motion';
import { useAuth } from '../../../shared/context/AuthContext';
import { directionalSlideVariants, type NavigationDirection } from '../../../shared/utils/animations';
import { useTheme } from '../../../shared/hooks/useTheme';
import { useNotifications } from '../../notifications/useNotifications';
import useDM from '../../chat/hooks/useDM';
import NavRail from '../../../shared/components/NavRail';
import ProfileSettingsSection from '../components/ProfileSettingsSection';
import AppearanceSettingsSection from '../components/AppearanceSettingsSection';
import PrivacySettingsSection from '../components/PrivacySettingsSection';
import EncryptionBackupSection from '../components/EncryptionBackupSection';
import NotificationsSettingsSection from '../components/NotificationsSettingsSection';
import ShortcutsSettingsSection from '../components/ShortcutsSettingsSection';
import HelpFeedbackSection from '../components/HelpFeedbackSection';
import {
  isValidSection,
  SECTION_TITLES,
  SettingsSectionId,
  VALID_SECTIONS,
} from '../utils/settingsHelpers';

interface NavSectionItem {
  id: SettingsSectionId;
  label: string;
  icon: React.ReactNode;
}

const NAV_ITEMS: ReadonlyArray<NavSectionItem> = [
  {
    id: 'profile',
    label: 'Profile Settings',
    icon: (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
        <circle cx="12" cy="7" r="4" />
      </svg>
    ),
  },
  {
    id: 'appearance',
    label: 'Appearance',
    icon: (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="5" />
        <line x1="12" y1="1" x2="12" y2="3" /><line x1="12" y1="21" x2="12" y2="23" />
        <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" /><line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
        <line x1="1" y1="12" x2="3" y2="12" /><line x1="21" y1="12" x2="23" y2="12" />
        <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" /><line x1="18.36" y1="5.64" x2="19.78" y2="4.22" />
      </svg>
    ),
  },
  {
    id: 'privacy',
    label: 'Privacy & Security',
    icon: (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
        <path d="M7 11V7a5 5 0 0 1 10 0v4" />
      </svg>
    ),
  },
  {
    id: 'notifications',
    label: 'Notifications',
    icon: (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
        <path d="M13.73 21a2 2 0 0 1-3.46 0" />
      </svg>
    ),
  },
  {
    id: 'shortcuts',
    label: 'Shortcuts',
    icon: (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2" y="4" width="20" height="16" rx="2" ry="2" />
        <line x1="6" y1="8" x2="6" y2="8" /><line x1="10" y1="8" x2="10" y2="8" />
        <line x1="14" y1="8" x2="14" y2="8" /><line x1="18" y1="8" x2="18" y2="8" />
        <line x1="8" y1="16" x2="16" y2="16" />
      </svg>
    ),
  },
  {
    id: 'help',
    label: 'Help & Feedback',
    icon: (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="10" />
        <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
    ),
  },
];

export default function SettingsPage() {
  const { user, setUser, logout } = useAuth();
  const { theme, setTheme } = useTheme();
  const params = useParams();
  const rawSection = typeof params?.section === 'string' ? params.section : 'profile';
  const sectionParam: SettingsSectionId = isValidSection(rawSection) ? rawSection : 'profile';

  const { unreadCount } = useNotifications(user);
  const { pendingCount } = useDM();

  const [activeSection, setActiveSection] = useState<SettingsSectionId>(sectionParam);
  const [sectionDirection, setSectionDirection] = useState<NavigationDirection>(1);
  const [mobileActiveView, setMobileActiveView] = useState<'sidebar' | 'chat'>(() =>
    typeof window !== 'undefined' && window.innerWidth <= 768 ? 'sidebar' : 'chat'
  );

  useEffect(() => {
    setActiveSection((prev) => {
      const prevIdx = VALID_SECTIONS.indexOf(prev);
      const nextIdx = VALID_SECTIONS.indexOf(sectionParam);
      if (prevIdx !== nextIdx) {
        setSectionDirection(nextIdx >= prevIdx ? 1 : -1);
        return sectionParam;
      }
      return prev;
    });
  }, [sectionParam]);

  useEffect(() => {
    const handlePopState = (e: PopStateEvent) => {
      const isMobile = typeof window !== 'undefined' && window.innerWidth <= 768;
      const pathParts = window.location.pathname.split('/');
      const sec = pathParts[2];
      if (isValidSection(sec)) {
        setActiveSection(sec);
      }
      if (isMobile) {
        setMobileActiveView(e.state?.view || 'sidebar');
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined' && window.history.state?.view === undefined) {
      window.history.replaceState({ section: activeSection, view: mobileActiveView }, '');
    }
  }, [activeSection, mobileActiveView]);

  const handleSelectSection = (secOrPath: string) => {
    const sec = secOrPath.replace('/settings/', '').trim();
    if (isValidSection(sec)) {
      const prevIdx = VALID_SECTIONS.indexOf(activeSection);
      const nextIdx = VALID_SECTIONS.indexOf(sec);
      setSectionDirection(nextIdx >= prevIdx ? 1 : -1);
      setActiveSection(sec);
    }
    setMobileActiveView('chat');
    if (typeof window !== 'undefined') {
      window.history.pushState({ section: sec, view: 'chat' }, '', `/settings/${sec}`);
    }
  };

  return (
    <div className={`chat-app-shell mobile-view-${mobileActiveView}`}>
      <NavRail
        activeTab="settings"
        unreadCount={unreadCount}
        pendingCount={pendingCount}
        onSettingsClick={() => {
          setMobileActiveView('sidebar');
          setActiveSection('profile');
          if (typeof window !== 'undefined') {
            window.history.pushState({ section: 'profile', view: 'sidebar' }, '', '/settings/profile');
          }
        }}
        onLogout={logout}
      />

      <aside className="sidebar settings-sidebar">
        <div className="settings-sidebar-header">
          <div className="sidebar-brand">
            <span className="brand-dot" />
            <h2>Settings</h2>
          </div>
        </div>

        <nav className="settings-nav-list">
          {NAV_ITEMS.map(({ id, label, icon }) => (
            <button
              key={id}
              type="button"
              className={`settings-nav-item ${activeSection === id ? 'active' : ''}`}
              onClick={() => handleSelectSection(id)}
            >
              {icon}
              <span>{label}</span>
            </button>
          ))}

          <div className="settings-nav-divider" />

          <button type="button" className="settings-nav-item settings-nav-logout" onClick={logout}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              <polyline points="16 17 21 12 16 7" />
              <line x1="21" y1="12" x2="9" y2="12" />
            </svg>
            <span>Sign Out</span>
          </button>
        </nav>
      </aside>

      <main className="main">
        <header className="chat-header">
          <div className="header-left">
            <button
              className="mobile-back-btn"
              onClick={() => {
                setSectionDirection(-1);
                setMobileActiveView('sidebar');
                if (typeof window !== 'undefined') {
                  window.history.pushState({ section: activeSection, view: 'sidebar' }, '', `/settings/${activeSection}`);
                }
              }}
              title="Back to Settings Menu"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <line x1="19" y1="12" x2="5" y2="12" />
                <polyline points="12 19 5 12 12 5" />
              </svg>
            </button>
            <div className="header-avatar-badge settings-header-badge">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
              </svg>
            </div>
            <div className="header-room-info">
              <h2 className="header-room-name">{SECTION_TITLES[activeSection]}</h2>
              <div className="header-room-meta">
                <span className="meta-pill">DropTalk</span>
              </div>
            </div>
          </div>

          <div className="header-right" />
        </header>

        <div className="settings-content-panel overflow-x-hidden">
          <div className="settings-container-inner">
            <AnimatePresence mode="wait" custom={sectionDirection} initial={false}>
              <motion.div
                key={activeSection}
                custom={sectionDirection}
                variants={directionalSlideVariants}
                initial="initial"
                animate="animate"
                exit="exit"
              >
                {activeSection === 'profile' && (
                  <ProfileSettingsSection user={user} onUserUpdated={setUser} />
                )}
                {activeSection === 'appearance' && (
                  <AppearanceSettingsSection theme={theme} onSelectTheme={setTheme} />
                )}
                {activeSection === 'privacy' && (
                  <>
                    <PrivacySettingsSection user={user} onUserUpdated={setUser} onLogout={logout} />
                    <EncryptionBackupSection />
                  </>
                )}
                {activeSection === 'notifications' && (
                  <NotificationsSettingsSection user={user} onUserUpdated={setUser} />
                )}
                {activeSection === 'shortcuts' && <ShortcutsSettingsSection />}
                {activeSection === 'help' && <HelpFeedbackSection />}
              </motion.div>
            </AnimatePresence>
          </div>
        </div>
      </main>
    </div>
  );
}
