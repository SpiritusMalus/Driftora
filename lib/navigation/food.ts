import type { FoodEntry } from '@/lib/core/db/schema';
import { localDayKey, parseDayKey } from '@/lib/i18n/formatDay';

export function parseDiaryDay(value: unknown, today = localDayKey(new Date())) {
  if (typeof value !== 'string' || value > today) return null;
  const date = parseDayKey(value);
  return date && localDayKey(date) === value ? value : null;
}

export function parseFoodEntryId(value: unknown) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

export function foodDiaryHref(day: string, focusEntry?: number) {
  return {
    pathname: '/food' as const,
    params: { day, focusEntry: focusEntry == null ? '' : String(focusEntry) },
  };
}

export function foodEntryHref(id: number, day: string) {
  return { pathname: '/food/[id]' as const, params: { id: String(id), day } };
}

export function loggedFoodHref(entry: Pick<FoodEntry, 'id' | 'ts' | 'parseStatus'>) {
  const day = localDayKey(entry.ts);
  return entry.parseStatus == null ? foodEntryHref(entry.id, day) : foodDiaryHref(day, entry.id);
}
