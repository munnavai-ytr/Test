'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { AlertCircle, Ban, Check, Loader2, RefreshCw, Search, X } from 'lucide-react';
import type { StyleCategoryGroup, StyleEntry } from '@/lib/types';

interface StyleSheetModalProps {
  open: boolean;
  onClose: () => void;
  onSelect: (style: StyleEntry) => void;
  selectedFolder?: string;
  mySkills?: StyleEntry[];
  categories: StyleCategoryGroup[];
  totalCount: number;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}

export default function StyleSheetModal({
  open,
  onClose,
  onSelect,
  selectedFolder,
  mySkills = [],
  categories,
  totalCount,
  loading,
  error,
  onRetry,
}: StyleSheetModalProps) {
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

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return categories;
    return categories
      .map((group) => {
        const matchesCategory = group.category.toLowerCase().includes(q);
        const styles = matchesCategory
          ? group.styles
          : group.styles.filter((s) => {
              return (
                s.nameEn.toLowerCase().includes(q) ||
                s.nameZh.toLowerCase().includes(q) ||
                s.folder.toLowerCase().includes(q) ||
                s.formerly.toLowerCase().includes(q)
              );
            });
        return { ...group, styles };
      })
      .filter((group) => group.styles.length > 0);
  }, [categories, query]);

  const filteredMySkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return mySkills;
    if ('my skills'.includes(q)) return mySkills;
    return mySkills.filter(
      (s) =>
        s.nameEn.toLowerCase().includes(q) ||
        s.formerly.toLowerCase().includes(q) ||
        s.folder.toLowerCase().includes(q)
    );
  }, [mySkills, query]);

  const visibleCount = useMemo(
    () =>
      filteredMySkills.length +
      filteredGroups.reduce((acc, g) => acc + g.styles.length, 0),
    [filteredGroups, filteredMySkills]
  );

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-50 flex flex-col justify-end sm:items-center sm:justify-center"
          role="dialog"
          aria-modal="true"
          aria-label="Select Style"
        >
          <motion.button
            type="button"
            aria-label="Close style picker"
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
                  Select Style
                </h2>
                <p className="text-xs text-[#939AA8] tabular-nums">
                  {loading
                    ? 'Loading Lemo-Opuscar index…'
                    : error && mySkills.length === 0
                      ? 'Could not load style list'
                      : `${visibleCount} of ${totalCount + mySkills.length} styles`}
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
            <div className="border-b border-[#1D2028] px-4 py-3 sm:px-5">
              <div className="relative flex items-center">
                <Search className="pointer-events-none absolute left-3 h-4 w-4 text-[#666D7A]" />
                <input
                  ref={inputRef}
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search styles by name, category, or folder…"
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

            {/* List */}
            <div className="flex-1 overflow-y-auto overscroll-contain pb-6">
              {loading && filteredMySkills.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-sm text-[#939AA8]">
                  <Loader2 className="h-5 w-5 animate-spin text-[#E5A93C]" />
                  <span>Fetching styles from GitHub…</span>
                </div>
              ) : error && filteredMySkills.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
                  <AlertCircle className="h-6 w-6 text-rose-400" />
                  <p className="max-w-md text-sm text-[#F2F3F5]">{error}</p>
                  <button
                    type="button"
                    onClick={onRetry}
                    className="mt-1 inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[#2B303C] bg-[#171A20] px-4 text-sm font-medium text-[#F2F3F5] transition-colors hover:bg-[#1E222B]"
                  >
                    <RefreshCw className="h-4 w-4" />
                    <span>Retry</span>
                  </button>
                </div>
              ) : filteredMySkills.length === 0 && filteredGroups.length === 0 ? (
                <div className="px-6 py-14 text-center text-sm text-[#939AA8]">
                  No styles match “{query}”.
                </div>
              ) : (
                <div className="divide-y divide-[#1D2028]">
                  {filteredMySkills.length > 0 && (
                    <section key="my-skills">
                      <h3 className="sticky top-0 z-10 border-b border-[#1A1D24] bg-[#121418]/95 px-4 py-2 text-xs font-semibold text-[#E5A93C] backdrop-blur-sm sm:px-5">
                        My Skills
                      </h3>
                      <div className="divide-y divide-[#1A1D24]/70">
                        {filteredMySkills.map((style) => {
                          const isSelected = selectedFolder === style.folder;
                          return (
                            <button
                              key={style.folder}
                              type="button"
                              onClick={() => {
                                onSelect(style);
                                onClose();
                              }}
                              className={`flex min-h-[56px] w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors sm:px-5 ${
                                isSelected
                                  ? 'bg-[#E5A93C]/10'
                                  : 'hover:bg-[#171A20] active:bg-[#1D2129]'
                              }`}
                            >
                              <div className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-medium text-[#F2F3F5]">
                                  {style.nameEn}
                                </span>
                                <span className="mt-0.5 block font-mono text-[11px] text-[#8E95A2]">
                                  Saved skill.md
                                </span>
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
                    </section>
                  )}

                  {filteredGroups.map((group) => (
                    <section key={group.category}>
                      <h3 className="sticky top-0 z-10 border-b border-[#1A1D24] bg-[#121418]/95 px-4 py-2 text-xs font-semibold text-[#939AA8] backdrop-blur-sm sm:px-5">
                        {group.category}
                      </h3>
                      <div className="divide-y divide-[#1A1D24]/70">
                        {group.styles.map((style) => {
                          const isSelected = selectedFolder === style.folder;
                          return (
                            <button
                              key={style.folder}
                              type="button"
                              disabled={style.disabled}
                              onClick={() => {
                                if (style.disabled) return;
                                onSelect(style);
                                onClose();
                              }}
                              className={`flex min-h-[56px] w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors sm:px-5 ${
                                style.disabled
                                  ? 'cursor-not-allowed opacity-50'
                                  : isSelected
                                    ? 'bg-[#E5A93C]/10'
                                    : 'hover:bg-[#171A20] active:bg-[#1D2129]'
                              }`}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-baseline gap-2">
                                  <span className="truncate text-sm font-medium text-[#F2F3F5]">
                                    {style.nameEn}
                                  </span>
                                  {style.nameZh && (
                                    <span className="truncate text-xs text-[#666D7A]">
                                      {style.nameZh}
                                    </span>
                                  )}
                                </div>
                                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-[#666D7A]">
                                  <span className="font-mono text-[11px]">{style.folder}</span>
                                  {style.disabled && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <span className="inline-flex items-center gap-1 text-amber-300/90">
                                        <Ban className="h-3 w-3 shrink-0" />
                                        <span>Needs image generator</span>
                                      </span>
                                    </>
                                  )}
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
                    </section>
                  ))}
                </div>
              )}
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
