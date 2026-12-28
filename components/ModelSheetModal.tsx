'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { AlertCircle, Check, KeyRound, Loader2, RefreshCw, Search, X } from 'lucide-react';
import type { GeminiModelEntry } from '@/lib/types';

interface ModelSheetModalProps {
  open: boolean;
  onClose: () => void;
  onSelect: (model: GeminiModelEntry) => void;
  selectedModelId: string;
  models: GeminiModelEntry[];
  loading: boolean;
  error: string | null;
  hasApiKey: boolean;
  onRetry: () => void;
  onOpenApiKey: () => void;
}

export default function ModelSheetModal({
  open,
  onClose,
  onSelect,
  selectedModelId,
  models,
  loading,
  error,
  hasApiKey,
  onRetry,
  onOpenApiKey,
}: ModelSheetModalProps) {
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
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

  const filteredModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) =>
        m.displayName.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q)
    );
  }, [models, query]);

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-50 flex flex-col justify-end sm:items-center sm:justify-center"
          role="dialog"
          aria-modal="true"
          aria-label="Select Model"
        >
          <motion.button
            type="button"
            aria-label="Close model picker"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={onClose}
            className="absolute inset-0 bg-black/70 backdrop-blur-[2px]"
          />

          <motion.div
            initial={{ y: '100%', opacity: 0.9 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: '100%', opacity: 0.9 }}
            transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
            className="relative z-10 flex w-full max-w-2xl flex-col overflow-hidden rounded-t-3xl border border-[#232730] bg-[#121418] sm:max-h-[82vh] sm:rounded-2xl max-h-[88dvh]"
          >
            {/* Mobile drag handle */}
            <div className="flex justify-center pt-2.5 pb-1 sm:hidden">
              <div className="h-1 w-10 rounded-full bg-[#303642]" />
            </div>

            {/* Header */}
            <div className="flex items-center justify-between gap-4 border-b border-[#1D2028] px-4 py-3 sm:px-5">
              <div className="min-w-0">
                <h2 className="font-display text-base font-semibold tracking-tight text-[#F2F3F5]">
                  Select Model
                </h2>
                <p className="text-xs text-[#939AA8] tabular-nums">
                  {!hasApiKey
                    ? 'Save an API key to load models'
                    : loading
                      ? 'Loading models from ai.models.list()…'
                      : error
                        ? 'Could not load models'
                        : `${filteredModels.length} of ${models.length} models`}
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close"
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-[#939AA8] transition-colors hover:bg-[#1C2028] hover:text-[#F2F3F5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Search bar */}
            {hasApiKey && (
              <div className="border-b border-[#1D2028] px-4 py-3 sm:px-5">
                <div className="relative flex items-center">
                  <Search className="pointer-events-none absolute left-3 h-4 w-4 text-[#666D7A]" />
                  <input
                    ref={inputRef}
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search models by display name or id…"
                    className="h-11 w-full rounded-xl border border-[#232730] bg-[#0B0C0E] pl-9 pr-10 text-sm text-[#F2F3F5] placeholder-[#666D7A] focus-visible:border-[#E5A93C] focus-visible:outline-none"
                  />
                  {query && (
                    <button
                      type="button"
                      onClick={() => setQuery('')}
                      aria-label="Clear search"
                      className="absolute right-2 flex h-8 w-8 items-center justify-center rounded-lg text-[#939AA8] hover:text-[#F2F3F5]"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* List */}
            <div className="flex-1 overflow-y-auto overscroll-contain pb-6">
              {!hasApiKey ? (
                <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
                  <KeyRound className="h-6 w-6 text-[#E5A93C]" />
                  <p className="max-w-sm text-sm text-[#CBD0DA]">
                    Add your Gemini API key first to load every model available to your key.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenApiKey();
                    }}
                    className="mt-1 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[#E5A93C] px-4 text-sm font-medium text-[#0B0C0E] transition-colors hover:bg-[#EEB854]"
                  >
                    <span>Open API Key</span>
                  </button>
                </div>
              ) : loading ? (
                <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-sm text-[#939AA8]">
                  <Loader2 className="h-5 w-5 animate-spin text-[#E5A93C]" />
                  <span>Loading all available models…</span>
                </div>
              ) : error ? (
                <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
                  <AlertCircle className="h-6 w-6 text-rose-400" />
                  <p className="max-w-md whitespace-pre-wrap break-words text-sm text-[#F2F3F5]">
                    {error}
                  </p>
                  <div className="mt-1 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={onRetry}
                      className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[#2B303C] bg-[#171A20] px-4 text-sm font-medium text-[#F2F3F5] transition-colors hover:bg-[#1E222B]"
                    >
                      <RefreshCw className="h-4 w-4" />
                      <span>Retry</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenApiKey();
                      }}
                      className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[#2B303C] bg-[#171A20] px-4 text-sm font-medium text-[#CBD0DA] transition-colors hover:bg-[#1E222B]"
                    >
                      <KeyRound className="h-4 w-4" />
                      <span>API Key</span>
                    </button>
                  </div>
                </div>
              ) : filteredModels.length === 0 ? (
                <div className="px-6 py-14 text-center text-sm text-[#939AA8]">
                  {models.length === 0
                    ? 'No models were returned for this API key.'
                    : `No models match “${query}”.`}
                </div>
              ) : (
                <div className="divide-y divide-[#1A1D24]/70">
                  {filteredModels.map((model) => {
                    const isSelected = selectedModelId === model.id;
                    return (
                      <button
                        key={model.id}
                        type="button"
                        onClick={() => {
                          onSelect(model);
                          onClose();
                        }}
                        className={`flex min-h-[56px] w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors sm:px-5 ${
                          isSelected
                            ? 'bg-[#E5A93C]/10'
                            : 'hover:bg-[#171A20] active:bg-[#1D2129]'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium text-[#F2F3F5]">
                            {model.displayName}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11px] text-[#666D7A]">
                            {model.id}
                          </div>
                        </div>
                        <div className="flex h-6 w-6 shrink-0 items-center justify-center">
                          {isSelected && (
                            <Check className="h-4 w-4 text-[#E5A93C]" />
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
