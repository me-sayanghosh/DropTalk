export const VALID_SECTIONS = [
  'profile',
  'appearance',
  'privacy',
  'notifications',
  'shortcuts',
  'help',
] as const;

export type SettingsSectionId = (typeof VALID_SECTIONS)[number];

export const SECTION_TITLES: Record<SettingsSectionId, string> = {
  profile: 'Profile Settings',
  appearance: 'Appearance & Theme',
  privacy: 'Privacy & Security',
  notifications: 'Notification Preferences',
  shortcuts: 'Keyboard Shortcuts',
  help: 'Help & Feedback',
};

export interface BlockedUserEntry {
  id: string;
  username: string;
  name?: string;
  profileImage?: string;
}

export function isValidSection(value?: string | null): value is SettingsSectionId {
  return Boolean(value && (VALID_SECTIONS as readonly string[]).includes(value));
}

export function extractApiError(err: unknown, fallback: string): string {
  if (typeof err === 'object' && err !== null) {
    const apiErr = err as { response?: { data?: { error?: string } }; message?: string };
    return apiErr.response?.data?.error || apiErr.message || fallback;
  }
  return fallback;
}
