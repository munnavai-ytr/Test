'use client';

import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { CheckCircle2, KeyRound, ShieldCheck, Trash2, X } from 'lucide-react';
import { getMaskedApiKeyDisplay } from '@/lib/gemini-client';

interface ApiKeySheetModalProps {
  open: boolean;
  onClose: () => void;
  apiKey: string;
  onSave: (newKey: string) => void;
  onRemove: () => void;
}

export default function ApiKeySheetModal({
  open,
  onClose,
  apiKey,
  onSave,
  onRemove,
}: ApiKeySheetModalProps) {
  const [draftKey, setDraftKey] = useState('');
  const [editing, setEditing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => {
      setDraftKey('');
      setErrorMsg(null);
      setEditing(!apiKey.trim());
    }, 0);
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    const focusTimer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 180);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('keydown', handleKey);
      window.clearTimeout(focusTimer);
    };
  }, [open, apiKey, onClose]);

  const handleSaveSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draftKey.trim();
    if (!trimmed) {
      setErrorMsg('Paste a valid Gemini API key before saving.');
      return;
    }
    if (trimmed.length < 10) {
      setErrorMsg('That key looks too short. Paste your full Gemini API key.');
      return;
    }
    setErrorMsg(null);
    setDraftKey('');
    setEditing(false);
    onSave(trimmed);
    onClose();
  };

  const handleRemoveClick = () => {
    setDraftKey('');
    setErrorMsg(null);
    setEditing(true);
    onRemove();
  };

  const hasKey = Boolean(apiKey.trim());

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-[60] flex flex-col justify-end sm:items-center sm:justify-center"
          role="dialog"
          aria-modal="true"
          aria-label="Gemini API Key"
        >
          <motion.button
            type="button"
            aria-label="Close API Key sheet"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={onClose}
            className="absolute inset-0 bg-black/75 backdrop-blur-[2px]"
          />

          <motion.div
            initial={{ y: '100%', opacity: 0.92 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: '100%', opacity: 0.92 }}
            transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
            className="relative z-10 flex w-full max-w-md flex-col overflow-hidden rounded-t-3xl border border-[#232730] bg-[#121418] sm:rounded-2xl"
          >
            {/* Mobile drag handle */}
            <div className="flex justify-center pt-2.5 pb-1 sm:hidden">
              <div className="h-1 w-10 rounded-full bg-[#303642]" />
            </div>

            {/* Header */}
            <div className="flex items-center justify-between gap-3 border-b border-[#1D2028] px-4 py-3 sm:px-5">
              <div className="flex min-w-0 items-center gap-2">
                <KeyRound className="h-4 w-4 shrink-0 text-[#E5A93C]" />
                <div className="min-w-0">
                  <h2 className="font-display text-base font-semibold tracking-tight text-[#F2F3F5]">
                    Gemini API Key
                  </h2>
                  <p className="text-xs text-[#8E95A2]">
                    {hasKey ? 'Saved in this browser' : 'Required to load models & generate'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close"
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-[#939AA8] transition-colors hover:bg-[#1C2028] hover:text-[#F2F3F5]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Body */}
            <div className="space-y-4 px-4 py-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-5 sm:pb-5">
              {hasKey && !editing && (
                <div className="space-y-3 rounded-xl border border-emerald-500/30 bg-emerald-950/15 p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-medium text-emerald-300">
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
                      <span>Key active in browser</span>
                    </div>
                    <span className="font-mono text-xs text-[#F2F3F5]">
                      {getMaskedApiKeyDisplay(apiKey)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setDraftKey('');
                        setEditing(true);
                        window.setTimeout(() => inputRef.current?.focus(), 40);
                      }}
                      className="inline-flex min-h-[40px] flex-1 items-center justify-center rounded-xl border border-[#2A303C] bg-[#171A20] px-3 text-xs font-medium text-[#F2F3F5] transition-colors hover:bg-[#1E222B]"
                    >
                      Change Key
                    </button>
                    <button
                      type="button"
                      onClick={handleRemoveClick}
                      className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-rose-500/35 bg-rose-950/25 px-3 text-xs font-medium text-rose-200 transition-colors hover:bg-rose-950/45"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>Remove</span>
                    </button>
                  </div>
                </div>
              )}

              {(!hasKey || editing) && (
                <form onSubmit={handleSaveSubmit} className="space-y-3">
                  <div>
                    <label
                      htmlFor="byok-gemini-key-input"
                      className="mb-1.5 block text-xs font-medium text-[#CBD0DA]"
                    >
                      {hasKey ? 'Enter new Gemini API key' : 'Paste your Gemini API key'}
                    </label>
                    <input
                      ref={inputRef}
                      id="byok-gemini-key-input"
                      type="password"
                      value={draftKey}
                      onChange={(e) => {
                        setDraftKey(e.target.value);
                        if (errorMsg) setErrorMsg(null);
                      }}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="AIza..."
                      className="h-11 w-full rounded-xl border border-[#252A34] bg-[#0B0C0E] px-3 font-mono text-sm text-[#F2F3F5] placeholder-[#666D7A] focus-visible:border-[#E5A93C] focus-visible:outline-none"
                    />
                  </div>

                  {errorMsg && (
                    <p className="text-xs text-rose-300">{errorMsg}</p>
                  )}

                  <div className="flex items-center gap-2">
                    <button
                      type="submit"
                      className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-xl bg-[#E5A93C] px-4 text-sm font-semibold text-[#0B0C0E] transition-colors hover:bg-[#EEB854]"
                    >
                      Save Key
                    </button>
                    {hasKey && (
                      <button
                        type="button"
                        onClick={() => {
                          setDraftKey('');
                          setErrorMsg(null);
                          setEditing(false);
                        }}
                        className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#262B36] px-4 text-sm text-[#CBD0DA] hover:bg-[#1A1E26]"
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </form>
              )}

              <div className="flex items-start gap-2 rounded-xl border border-[#1E222B] bg-[#0E1014] p-3 text-[11px] leading-relaxed text-[#8E95A2]">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#E5A93C]" />
                <p>
                  Stored only in this browser&apos;s <code className="font-mono text-[#CBD0DA]">localStorage</code>. All Gemini requests (models, plan, code, retry, and Skill Maker videos) go directly from your browser to Google and are never sent to our server or logged.
                </p>
              </div>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
