'use client';

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import { useAuth } from '../../../shared/context/AuthContext';
import { api } from '../../../shared/utils/api';
import { SECTION_EASE } from '../../../shared/utils/animations';

export default function SetUsername() {
  const [username, setUsername] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const { setUser } = useAuth();
  const router = useRouter();

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      const { data } = await api.put('/auth/username', { username });
      setUser(data.user);
      router.push('/chat');
    } catch (err: unknown) {
      const axiosErr = err as { response?: { data?: { error?: string } }; message?: string };
      setErr(axiosErr.response?.data?.error || axiosErr.message || 'Failed to set username');
    } finally {
      setBusy(false);
    }
  }

  async function handleSkip() {
    setErr('');
    setBusy(true);
    try {
      const { data } = await api.put('/auth/username', { skip: true });
      setUser(data.user);
      router.push('/chat');
    } catch (err: unknown) {
      const axiosErr = err as { response?: { data?: { error?: string } }; message?: string };
      setErr(axiosErr.response?.data?.error || axiosErr.message || 'Failed to skip username setup');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="bauhaus-auth-page">
      <div className="bauhaus-auth-bg-circle" />
      <div className="bauhaus-auth-bg-square" />
      <div className="bauhaus-auth-bg-triangle" />

      <motion.div
        className="bauhaus-auth-card"
        initial={{ opacity: 0, y: 22, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.32, ease: SECTION_EASE }}
      >
        <div className="bauhaus-auth-top-bar">
          <span className="b-bar-yellow" />
          <span className="b-bar-red" />
          <span className="b-bar-blue" />
        </div>

        <div className="bauhaus-auth-header">
          <div className="bauhaus-logo-shapes">
            <span className="b-circle" />
            <span className="b-square" />
            <span className="b-triangle" />
          </div>
          <h1 className="bauhaus-auth-title">CHOOSE A USERNAME</h1>
          <p className="bauhaus-auth-subtitle">PICK A HANDLE FOR YOUR ACCOUNT</p>
        </div>

        <form onSubmit={handleSubmit} className="bauhaus-auth-form">
          <div className="bauhaus-form-group">
            <label className="bauhaus-label">USERNAME (3-24 CHARACTERS)</label>
            <input
              type="text"
              placeholder="e.g. alex_morgan"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoFocus
              minLength={3}
              maxLength={24}
              pattern="[a-zA-Z0-9_\-]+"
              required
              autoComplete="username"
              className="bauhaus-input"
            />
          </div>

          {err && (
            <div className="bauhaus-alert-error">
              <span>{err}</span>
            </div>
          )}

          <button type="submit" disabled={busy} className="bauhaus-btn bauhaus-btn-red w-full justify-center lg">
            {busy ? 'SAVING…' : 'CONTINUE TO WORKSPACE'}
          </button>
        </form>

        <div className="bauhaus-auth-footer-skip">
          <button
            type="button"
            onClick={handleSkip}
            disabled={busy}
            className="bauhaus-link-btn"
          >
            SKIP FOR NOW &rarr;
          </button>
        </div>
      </motion.div>
    </div>
  );
}
