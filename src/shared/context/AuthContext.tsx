'use client';

import React, { createContext, useContext, useEffect, useState, useCallback, useMemo, ReactNode } from 'react';
import { connectSocket, disconnectSocket } from '../utils/socket';
import { api, getAccessToken, getRefreshToken, setTokens, clearTokens } from '../utils/api';
import { clearAllCryptoKeys } from '../utils/crypto';
import { isLocalKeyUnbackedSync } from '../utils/keyBackup';
import { cacheManager } from '../utils/cacheManager';
import { STORAGE_KEYS } from '../utils/constants';
import { User } from '../../types';
import BauhausLoadingScreen from '../components/ui/BauhausLoadingScreen';

export interface LoginParams {
  accessToken: string;
  refreshToken: string;
  user: User;
}

export interface AuthContextType {
  user: User | null;
  token: string | null;
  login: (params: LoginParams) => void;
  logout: () => void;
  setUser: React.Dispatch<React.SetStateAction<User | null>>;
}

const AuthCtx = createContext<AuthContextType | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [bootstrapped, setBootstrapped] = useState<boolean>(false);

  useEffect(() => {
    let isSubscribed = true;
    const token = getAccessToken();
    setAccessToken(token);

    if (!token) {
      setBootstrapped(true);
      return;
    }

    // Safety fallback: maximum 1.5 seconds loading screen
    const safetyTimer = setTimeout(() => {
      if (isSubscribed) setBootstrapped(true);
    }, 1500);

    api
      .get<{ user: User }>('/auth/me', { timeout: 2500 })
      .then((r) => r.data)
      .then((data) => {
        if (!isSubscribed) return;
        if (data?.user) {
          const latestToken = getAccessToken() || token;
          setUser(data.user);
          setAccessToken(latestToken);
          connectSocket(latestToken);
        }
      })
      .catch((err) => {
        console.warn('[auth] session verification notice:', err?.response?.data?.error || err.message);
        if (err?.response?.status === 401) {
          clearTokens();
          clearAllCryptoKeys();
          cacheManager.clearAll();
          if (isSubscribed) {
            setAccessToken(null);
            setUser(null);
          }
        }
      })
      .finally(() => {
        clearTimeout(safetyTimer);
        if (isSubscribed) setBootstrapped(true);
      });

    return () => {
      isSubscribed = false;
      clearTimeout(safetyTimer);
    };
  }, []);

  useEffect(() => {
    const onHardLogout = () => {
      cacheManager.clearAll();
      setAccessToken(null);
      setUser(null);
      disconnectSocket();
    };
    window.addEventListener('app:hard-logout', onHardLogout);
    return () => window.removeEventListener('app:hard-logout', onHardLogout);
  }, []);

  const login = useCallback(({ accessToken: at, refreshToken: rt, user: u }: LoginParams) => {
    setTokens(at, rt);
    setAccessToken(at);
    setUser(u);
    connectSocket(at);
  }, []);

  const logout = useCallback(() => {
    // Logging out deletes this browser's encryption keys. Without a backup, history in
    // private rooms stays unreadable until another member shares the keys again.
    if (
      typeof window !== 'undefined' &&
      isLocalKeyUnbackedSync() &&
      !window.confirm(
        "Logging out removes your encryption keys from this device, and they aren't backed up.\n\n" +
          'You won\'t be able to read your private rooms\' history until another member shares the keys with you again. ' +
          'You can create a backup first under Settings > Privacy > Encryption Key Backup.\n\nLog out anyway?',
      )
    ) {
      return;
    }
    const refreshToken = getRefreshToken();
    const tokenNow = getAccessToken();
    if (tokenNow || refreshToken) {
      api.post('/auth/logout', { refreshToken }).catch(() => {});
    }
    clearTokens();
    clearAllCryptoKeys();
    cacheManager.clearAll();
    if (typeof window !== 'undefined') {
      localStorage.removeItem(STORAGE_KEYS.OFFLINE_QUEUE);
      localStorage.removeItem(STORAGE_KEYS.LAST_SEEN);
    }
    setAccessToken(null);
    setUser(null);
    disconnectSocket();
  }, []);

  const contextValue = useMemo(
    () => ({ user, token: accessToken, login, logout, setUser }),
    [user, accessToken, login, logout]
  );

  if (!bootstrapped) {
    return (
      <BauhausLoadingScreen
        title="DROPTALK"
        subtitle="LOADING WORKSPACE"
        stamp="LOADING"
      />
    );
  }

  return (
    <AuthCtx.Provider value={contextValue}>
      {children}
    </AuthCtx.Provider>
  );
}

export function useAuth(): AuthContextType {
  const context = useContext(AuthCtx);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
