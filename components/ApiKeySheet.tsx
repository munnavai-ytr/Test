'use client';

import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { KeyRound, Trash2, X } from 'lucide-react';
import { formatMaskedKeyPreview } from '@/lib/gemini-client';

interface ApiKeySheetProps {
  open: boolean;
  onClose: () => void;
  savedKey: string;
  onSaveKey: (key: string) => void;
  onRemoveKey: () => void;
}

export default function ApiKeySheet({
  open,
  onClose,
  savedKey,
  onSaveKey,
  onRemoveKey,
}: ApiKeySheetProps) {
  const [inputValue, setInputValue] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const handleClose = () => {
    setInputValue('');
    setValidationError(null);
    onClose();
  };

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setInputValue('');
        setValidationError(null);
        onClose();
      }
    };
    window.addEventListener('keydown', handleKey);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 180);
    return () => {
      window.removeEventListener('keydown', handleKey);
      window.clearTimeout(timer);
    };
  }, [open, onClose]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = inputValue.trim();
    if (!trimmed) {
      setValidationError('Enter a Gemini API key to save.');
      return;
    }
    setValidationError(null);
    onSaveKey(trimmed);
    setInputValue('');
    onClose();
  };

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-50 flex flex-col justify-end sm:items-center sm:justify-center"
          role="dialog"
          aria-modal="true"
          aria-label="API Key"
        >
          <motion.button
            type="button"
            aria-label="Close API Key sheet"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={handleClose}
            className="absolute inset-0 bg-black/70 backdrop-blur-[2px]"
          />

          <motion.div
            initial={{ y: '100%', opacity: 0.9 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: '100%', opacity: 0.9 }}
            transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
            className="relative z-10 flex w-full max-w-md flex-col overflow-hidden rounded-t-3xl border border-[#232730] bg-[#121418] sm:rounded-2xl"
          >
            {/* Mobile drag handle */}
            <div className="flex justify-center pt-2.5 pb-1 sm:hidden">
              <div className="h-1 w-10 rounded-full bg-[#303642]" />
            </div>

            {/* Header */}
            <div className="flex items-center justify-between gap-4 border-b border-[#1D2028] px-4 py-3 sm:px-5">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-[#E5A93C]" />
                <h2 className="font-display text-base font-semibold tracking-tight text-[#F2F3F5]">
                  API Key
                </h2>
              </div>
              <button
                type="button"
                onClick={handleClose}
                aria-label="Close"
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-[#939AA8] transition-colors hover:bg-[#1C2028] hover:text-[#F2F3F5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form
              onSubmit={handleSubmit}
              className="space-y-4 px-4 pt-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:px-5 sm:pb-5"
            >
              <p className="text-xs leading-relaxed text-[#939AA8]">
                Your Gemini API key is stored only in this browser&apos;s localStorage and sent directly to Google from your browser. It is never sent to our server or shown in logs.
              </p>

              {savedKey && (
                <div className="flex items-center justify-between gap-3 rounded-xl border border-[#232730] bg-[#0B0C0E] px-3 py-2.5">
                  <div className="min-w-0">
                    <p className="text-[11px] text-[#8E95A2]">Saved key</p>
                    <p className="font-mono text-xs text-[#F2F3F5]">
                      {formatMaskedKeyPreview(savedKey)}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onRemoveKey();
                      setInputValue('');
                      setValidationError(null);
                    }}
                    className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-950/25 px-3 text-xs font-medium text-rose-300 transition-colors hover:bg-rose-950/45"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    <span>Remove</span>
                  </button>
                </div>
              )}

              <div className="space-y-1.5">
                <label
                  htmlFor="gemini-byok-input"
                  className="block text-xs font-medium text-[#CBD0DA]"
                >
                  {savedKey ? 'Replace Gemini API key' : 'Enter Gemini API key'}
                </label>
                <input
                  id="gemini-byok-input"
                  ref={inputRef}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={inputValue}
                  onChange={(e) => {
                    setInputValue(e.target.value);
                    if (validationError) setValidationError(null);
                  }}
                  placeholder="AIza…"
                  className="h-11 w-full rounded-xl border border-[#232730] bg-[#0B0C0E] px-3.5 font-mono text-sm text-[#F2F3F5] placeholder-[#666D7A] focus-visible:border-[#E5A93C] focus-visible:outline-none"
                />
                {validationError && (
                  <p className="text-xs text-rose-400">{validationError}</p>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleClose}
                  className="inline-flex min-h-[44px] items-center justify-center rounded-xl border border-[#252A34] bg-[#171A20] px-4 text-xs font-medium text-[#CBD0DA] transition-colors hover:bg-[#1E222B]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-[#E5A93C] px-5 text-xs font-semibold text-[#0B0C0E] transition-colors hover:bg-[#EEB854]"
                >
                  Save Key
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
