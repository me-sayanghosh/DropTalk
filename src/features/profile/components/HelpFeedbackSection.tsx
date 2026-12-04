'use client';

import React, { useState, useEffect, useRef } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { modalBackdropVariants, modalPanelVariants } from '../../../shared/utils/animations';
import { useToast } from '../../../shared/context/ToastContext';

const FEEDBACK_CATEGORIES = [
  'General Feedback',
  'Bug Report',
  'Feature Request',
  'UI / UX Improvement',
] as const;

export const HelpFeedbackSection: React.FC = () => {
  const { showToast } = useToast();
  const [feedbackCategory, setFeedbackCategory] = useState<string>('General Feedback');
  const [isCategoryOpen, setIsCategoryOpen] = useState(false);
  const categoryRef = useRef<HTMLDivElement>(null);
  const [feedbackText, setFeedbackText] = useState('');
  const [showTermsModal, setShowTermsModal] = useState(false);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (categoryRef.current && !categoryRef.current.contains(e.target as Node)) {
        setIsCategoryOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  function handleSendFeedback(e: React.FormEvent) {
    e.preventDefault();
    if (!feedbackText.trim()) return;
    showToast('Thank you! Your feedback has been submitted.', 'success');
    setFeedbackText('');
  }

  return (
    <div>
      <h2 className="settings-section-title">Help &amp; Support Center</h2>
      <p className="settings-section-desc">
        Find guides, contact the DropTalk team, send feature requests, and view policy details.
      </p>

      <div className="help-cards-grid">
        <div className="help-card">
          <div className="help-card-icon yellow">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
          </div>
          <h3>Help Center</h3>
          <p>Browse tutorials, FAQs, and guides on workspace setup and E2EE encryption.</p>
          <a href="/privacy" className="help-card-link">
            Read Privacy &amp; Security Docs &rarr;
          </a>
        </div>

        <div className="help-card">
          <div className="help-card-icon red">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#ffffff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z" />
              <polyline points="22,6 12,13 2,6" />
            </svg>
          </div>
          <h3>Contact Us</h3>
          <p>Need assistance? Reach our support team at support@droptalk.app.</p>
          <a href="mailto:support@droptalk.app" className="help-card-link">Email Support &rarr;</a>
        </div>
      </div>

      <div className="feedback-form-card">
        <h3>Send Feedback</h3>
        <p>Have suggestions or encountered a bug? Let us know!</p>

        <form onSubmit={handleSendFeedback}>
          <div className="settings-field">
            <label>CATEGORY</label>
            <div className={`custom-select-container ${isCategoryOpen ? 'open' : ''}`} ref={categoryRef}>
              <button
                type="button"
                className="custom-select-trigger"
                onClick={() => setIsCategoryOpen((prev) => !prev)}
              >
                <span>{feedbackCategory}</span>
                <svg className="custom-select-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="6 9 12 15 18 9" />
                </svg>
              </button>

              {isCategoryOpen && (
                <div className="custom-select-dropdown">
                  {FEEDBACK_CATEGORIES.map((opt) => (
                    <div
                      key={opt}
                      className={`custom-select-option ${feedbackCategory === opt ? 'selected' : ''}`}
                      onClick={() => {
                        setFeedbackCategory(opt);
                        setIsCategoryOpen(false);
                      }}
                    >
                      <span>{opt}</span>
                      {feedbackCategory === opt && <span className="custom-select-check">✓</span>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="settings-field">
            <label>YOUR FEEDBACK</label>
            <textarea
              rows={4}
              value={feedbackText}
              onChange={(e) => setFeedbackText(e.target.value)}
              placeholder="Tell us what you think or describe the issue..."
              required
            />
          </div>

          <button type="submit" className="button-primary-pill" disabled={!feedbackText.trim()}>
            Submit Feedback
          </button>
        </form>
      </div>

      <div className="legal-footer">
        <button type="button" className="text-link" onClick={() => setShowTermsModal(true)}>
          Terms of Service &amp; Privacy Policy
        </button>
      </div>

      <AnimatePresence>
        {showTermsModal && (
          <motion.div
            variants={modalBackdropVariants}
            initial="initial"
            animate="animate"
            exit="exit"
            className="settings-modal-overlay"
            onClick={() => setShowTermsModal(false)}
          >
            <motion.div
              variants={modalPanelVariants}
              initial="initial"
              animate="animate"
              exit="exit"
              className="settings-modal-card"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-header">
                <h3>Terms of Service &amp; Privacy Policy</h3>
                <button type="button" onClick={() => setShowTermsModal(false)}>&times;</button>
              </div>
              <div className="modal-body">
                <h4>1. User Privacy</h4>
                <p>DropTalk respects your data privacy. All messages sent within private channels are end-to-end encrypted using AES-256 and RSA-2048 keys stored locally.</p>
                <h4>2. Direct Messaging</h4>
                <p>1-on-1 direct messages require recipient acceptance to prevent spam and unauthorized contact.</p>
                <h4>3. Data Protection</h4>
                <p>Your user profile credentials and email address are never shared with third parties.</p>
              </div>
              <div className="modal-footer">
                <button type="button" className="button-secondary-pill" onClick={() => setShowTermsModal(false)}>
                  Close
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default HelpFeedbackSection;
