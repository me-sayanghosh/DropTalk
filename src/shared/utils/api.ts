import axios, { AxiosError, InternalAxiosRequestConfig } from 'axios';
import { API_BASE, STORAGE_KEYS } from './constants';
import { cacheManager } from './cacheManager';

export const api = axios.create({ baseURL: API_BASE, timeout: 15000 });

api.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  if (typeof window !== 'undefined') {
    const token = localStorage.getItem(STORAGE_KEYS.ACCESS_TOKEN);
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
  }
  return config;
});

let inFlightRefreshPromise: Promise<{ accessToken: string; refreshToken: string }> | null = null;

function hardLogout() {
  if (typeof window !== 'undefined') {
    cacheManager.clearAll();
    localStorage.removeItem(STORAGE_KEYS.ACCESS_TOKEN);
    localStorage.removeItem(STORAGE_KEYS.REFRESH_TOKEN);
    localStorage.removeItem(STORAGE_KEYS.OFFLINE_QUEUE);
    localStorage.removeItem(STORAGE_KEYS.LAST_SEEN);
    localStorage.removeItem(STORAGE_KEYS.RSA_KEYS);
    localStorage.removeItem(STORAGE_KEYS.ROOM_KEYS);
    window.dispatchEvent(new Event('app:hard-logout'));
    window.location.href = '/join';
  }
}

/**
 * Performs a single-flight refresh token exchange shared across HTTP and Socket.IO
 * so overlapping 401s never replay an already-rotated single-use refresh token.
 */
export async function refreshAuthTokens(): Promise<{ accessToken: string; refreshToken: string }> {
  if (inFlightRefreshPromise) return inFlightRefreshPromise;

  const refreshToken = typeof window !== 'undefined' ? localStorage.getItem(STORAGE_KEYS.REFRESH_TOKEN) : null;
  if (!refreshToken) {
    throw new Error('No refresh token available');
  }

  inFlightRefreshPromise = axios
    .post<{ accessToken: string; refreshToken: string; error?: string }>(`${API_BASE}/auth/refresh`, {
      refreshToken,
    })
    .then(({ data }) => {
      if (data.error && data.error.includes('reuse detected')) {
        hardLogout();
        throw new Error(data.error);
      }
      if (typeof window !== 'undefined') {
        localStorage.setItem(STORAGE_KEYS.ACCESS_TOKEN, data.accessToken);
        localStorage.setItem(STORAGE_KEYS.REFRESH_TOKEN, data.refreshToken);
      }
      return { accessToken: data.accessToken, refreshToken: data.refreshToken };
    })
    .catch((err) => {
      hardLogout();
      throw err;
    })
    .finally(() => {
      inFlightRefreshPromise = null;
    });

  return inFlightRefreshPromise;
}

api.interceptors.response.use(
  (response) => response,
  async (error: AxiosError<{ error?: string }>) => {
    const originalRequest = error.config as InternalAxiosRequestConfig & { _retry?: boolean };

    if (error.response?.status === 401 && !originalRequest?._retry) {
      const errMsg = error.response?.data?.error || '';

      if (errMsg.includes('reuse detected')) {
        hardLogout();
        return Promise.reject(error);
      }

      const refreshToken = typeof window !== 'undefined' ? localStorage.getItem(STORAGE_KEYS.REFRESH_TOKEN) : null;
      if (!refreshToken) {
        return Promise.reject(error);
      }

      originalRequest._retry = true;
      const { accessToken } = await refreshAuthTokens();
      originalRequest.headers.Authorization = `Bearer ${accessToken}`;
      return api(originalRequest);
    }

    return Promise.reject(error);
  }
);

export function getAccessToken(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(STORAGE_KEYS.ACCESS_TOKEN);
}

export function getRefreshToken(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem(STORAGE_KEYS.REFRESH_TOKEN);
}

export function setTokens(accessToken: string, refreshToken: string): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(STORAGE_KEYS.ACCESS_TOKEN, accessToken);
  localStorage.setItem(STORAGE_KEYS.REFRESH_TOKEN, refreshToken);
}

export function clearTokens(): void {
  if (typeof window === 'undefined') return;
  localStorage.removeItem(STORAGE_KEYS.ACCESS_TOKEN);
  localStorage.removeItem(STORAGE_KEYS.REFRESH_TOKEN);
}
