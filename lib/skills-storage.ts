'use client';

import { STORAGE_SKILLS } from './constants';
import type { SavedSkill, StyleEntry } from './types';

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: number; message?: string };
  return (
    e.name === 'QuotaExceededError' ||
    e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    e.code === 22 ||
    e.code === 1014 ||
    /quota|storage.*full|exceeded/i.test(e.message ?? '')
  );
}

export function loadSavedSkills(): SavedSkill[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_SKILLS);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is SavedSkill => {
        if (!item || typeof item !== 'object') return false;
        const s = item as Partial<SavedSkill>;
        return (
          typeof s.id === 'string' &&
          typeof s.name === 'string' &&
          typeof s.content === 'string' &&
          s.content.length > 0
        );
      })
      .map((s) => ({
        ...s,
        createdAt: typeof s.createdAt === 'string' ? s.createdAt : new Date().toISOString(),
        modelId: typeof s.modelId === 'string' ? s.modelId : '',
        sourceVideoNames: Array.isArray(s.sourceVideoNames) ? s.sourceVideoNames : [],
        charCount: typeof s.charCount === 'number' ? s.charCount : s.content.length,
      }));
  } catch {
    return [];
  }
}

export function saveSkillToStorage(
  skill: SavedSkill
): { ok: true; skills: SavedSkill[] } | { ok: false; error: string; skills: SavedSkill[] } {
  const existing = loadSavedSkills().filter((s) => s.id !== skill.id);
  const next = [skill, ...existing];
  try {
    window.localStorage.setItem(STORAGE_SKILLS, JSON.stringify(next));
    return { ok: true, skills: next };
  } catch (err) {
    if (isQuotaError(err)) {
      return {
        ok: false,
        error:
          'Browser storage is full (localStorage quota exceeded). You can still preview and download skill.md, or delete older saved skills to free space.',
        skills: loadSavedSkills(),
      };
    }
    return {
      ok: false,
      error: `Failed to save skill to localStorage: ${err instanceof Error ? err.message : String(err)}`,
      skills: loadSavedSkills(),
    };
  }
}

export function deleteSavedSkill(
  id: string
): { ok: true; skills: SavedSkill[] } | { ok: false; error: string } {
  const next = loadSavedSkills().filter((s) => s.id !== id);
  try {
    window.localStorage.setItem(STORAGE_SKILLS, JSON.stringify(next));
    return { ok: true, skills: next };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to delete skill from localStorage: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function skillToStyleEntry(skill: SavedSkill): StyleEntry {
  const slug =
    skill.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || skill.id;
  return {
    nameEn: skill.name,
    nameZh: '',
    folder: `skill:${skill.id}`,
    category: 'My Skills',
    formerly: slug,
    demo: '',
    disabled: false,
    styleMdPath: 'localStorage/skill.md',
    isCustomSkill: true,
    skillId: skill.id,
  };
}

export function downloadSkillMarkdown(name: string, content: string): void {
  const safeBase =
    name
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'custom';
  const fileName = safeBase === 'skill' ? 'skill.md' : `${safeBase}-skill.md`;
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
