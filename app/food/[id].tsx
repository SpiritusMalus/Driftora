import { usePreventRemove } from '@react-navigation/native';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Alert, Image, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ItemCard } from '@/components/food/ItemCard';
import { useMealWeightFields } from '@/components/food/useMealWeightFields';
import { MealFooterTotal } from '@/components/food/MealFooterTotal';
import { MealChips } from '@/components/food/MealChips';
import { ApproxBadge } from '@/components/food/nutrientViews';
import { Card } from '@/components/ui/Card';
import { DAY_NAV_BACK_DAYS, DayNav } from '@/components/ui/DayNav';
import { PrimaryButton } from '@/components/ui/PrimaryButton';
import { Screen } from '@/components/ui/Screen';
import { TextField } from '@/components/ui/TextField';
import { needsAiConsent } from '@/lib/core/consent/consent';
import { useDatabase } from '@/lib/core/db/DatabaseProvider';
import {
  confirmFoodEntry,
  deleteFoodEntry,
  draftFromStoredEntry,
  getFoodEntry,
  repeatFoodEntry,
  updateFoodEntry,
} from '@/lib/core/db/food';
import { getFoodPhotoUri } from '@/lib/core/db/foodPhotos';
import type { FoodEntry } from '@/lib/core/db/schema';
import { ensureSettings } from '@/lib/core/db/settings';
import { mealTypeForEntry, type MealType } from '@/lib/core/insights/mealType';
import { daysAgo, localDayKey, tsOnDay } from '@/lib/i18n/formatDay';
import { foodDiaryHref, parseDiaryDay, parseFoodEntryId } from '@/lib/navigation/food';
import type { MealDraft, NutritionAlternative, Region } from '@/lib/core/services/foodParser';
import { getFoodParser, resolveRegion } from '@/lib/core/services/foodParserProvider';
import {
  type ManualMacroInput,
  removeDraftItem,
  withItemAlternative,
  withItemGrams,
  withItemManualMacros,
  withItemReplacement,
  withOriginalItemMatch,
} from '@/lib/core/services/mealDraft';
import { useTheme } from '@/lib/theme/theme';

/// View and edit a saved meal with the same ingredient cards as a new entry.
export default function FoodEntryScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const navigation = useNavigation();
  const db = useDatabase();
  const { id, day: sourceDay } = useLocalSearchParams<{ id?: string; day?: string }>();
  const entryId = parseFoodEntryId(id);

  const [entry, setEntry] = useState<FoodEntry | null>(null);
  const [photoUri, setPhotoUri] = useState<string | null>(null);
  const [draft, setDraft] = useState<MealDraft | null>(null);
  const originalDraft = useRef<MealDraft | null>(null);
  const leavingAfterWrite = useRef(false);
  const [rawText, setRawText] = useState('');
  // Meal-of-day chips: start from the stored pick; old rows without one show
  // the same keyword/clock guess the day list uses, so what's edited here
  // matches what the user saw there.
  const [meal, setMeal] = useState<MealType | null>(null);
  // The day the entry files under. «Вчера забыл записать ужин» finally has an
  // answer on the food side too: log now, then move the entry to its real day —
  // the same half-of-the-complaint the workout edit screen closed (#214). The
  // DB layer took an arbitrary `ts` all along; only the UI was missing.
  const [day, setDay] = useState('');
  const [region, setRegion] = useState<Region>('RU');
  const [aiConsent, setAiConsent] = useState(false);
  const [aiConsentVersion, setAiConsentVersion] = useState('');
  // Honour the log screen's «скрыть калории» comfort here too, so a user who
  // hid them doesn't get them back the moment they open a saved entry to edit.
  const [hideCalories, setHideCalories] = useState(false);
  const [writeAction, setWriteAction] = useState<'save' | 'repeat' | 'delete' | null>(null);
  const writeInFlight = useRef(false);
  const busy = writeAction != null;
  const { scrollRef, weightFieldProps } = useMealWeightFields();
  // The update/repeat write threw — without a visible line the tap looks
  // ignored and the user leaves sure the change landed.
  const [saveIssue, setSaveIssue] = useState(false);
  const [missingId, setMissingId] = useState<number>();
  // Bumped on every dish removal: ItemCard holds internal state (manual macro
  // strings, an open search panel) and the list is keyed by index, so without
  // a remount the removed dish's state would bleed into its successor.
  const [itemsGen, setItemsGen] = useState(0);

  useEffect(() => {
    let active = true;
    setPhotoUri(null);
    setMissingId(undefined);
    void (async () => {
      if (!db || entryId == null) return;
      const [detail, settings, photo] = await Promise.all([
        getFoodEntry(db, entryId), ensureSettings(db), getFoodPhotoUri(db, entryId).catch(() => null),
      ]);
      if (!active) return;
      if (!detail) {
        setMissingId(entryId);
        return;
      }
      const r = resolveRegion(settings.region);
      const d = draftFromStoredEntry(r, detail.items);
      originalDraft.current = d;
      leavingAfterWrite.current = false;
      setEntry(detail.entry);
      setPhotoUri(photo);
      setRawText(detail.entry.rawText);
      setMeal(detail.entry.meal ?? mealTypeForEntry(detail.entry.rawText, detail.entry.ts));
      setDay(localDayKey(detail.entry.ts));
      setDraft(d);
      setRegion(r);
      setAiConsent(settings.aiFoodParseConsent);
      setAiConsentVersion(settings.aiFoodParseConsentVersion);
      setHideCalories(settings.hideCalories);
      // Opening the entry IS the deferred review of an adopted (background)
      // parse — rest the «≈ проверьте» pill. Fire-and-forget: reading must not
      // wait on a write.
      if (!detail.entry.confirmed && detail.entry.parseStatus == null) void confirmFoodEntry(db, entryId);
    })();
    return () => {
      active = false;
    };
  }, [db, entryId]);

  const original = originalDraft.current;
  const hasUnsavedChanges = Boolean(entry && draft && original && (
    rawText.trim() !== entry.rawText.trim() ||
    day !== localDayKey(entry.ts) ||
    meal !== (entry.meal ?? mealTypeForEntry(entry.rawText, entry.ts)) ||
    draft.items.length !== original.items.length ||
    draft.items.some((item, index) => (
      item.grams !== original.items[index].grams || item.per100 !== original.items[index].per100
    ))
  ));
  usePreventRemove(hasUnsavedChanges || busy, ({ data }) => {
    if (leavingAfterWrite.current) {
      navigation.dispatch(data.action);
      return;
    }
    if (writeInFlight.current) return;
    Alert.alert(t('settings.unsavedTitle'), undefined, [
      { text: t('settings.unsavedStay'), style: 'cancel' },
      {
        text: t('settings.unsavedLeave'),
        style: 'destructive',
        onPress: () => navigation.dispatch(data.action),
      },
    ]);
  });

  function onGrams(index: number, grams: number) {
    setDraft((prev) => (prev ? withItemGrams(prev, index, grams) : prev));
  }

  function onRemove(index: number) {
    // Remount the remaining cards (see itemsGen): the successor must not
    // inherit the removed dish's typed macros or open search panel.
    setItemsGen((g) => g + 1);
    setDraft((prev) => (prev ? removeDraftItem(prev, index) : prev));
  }

  function onReplace(index: number, replacement: NutritionAlternative) {
    setDraft((prev) => (prev ? withItemReplacement(prev, index, replacement) : prev));
  }

  // Stored entries carry no ranked alternatives, so this never fires in practice
  // — wired only to satisfy the shared card's contract.
  function onSelectAlternative(index: number, altIndex: number) {
    setDraft((prev) => (prev ? withItemAlternative(prev, index, altIndex) : prev));
  }

  // Any dish can be corrected here — «Изменить БЖУ» opens the same per-100g
  // editor the log screen has; kcal follows the macros by the one formula.
  function onManualMacros(index: number, macros: ManualMacroInput) {
    setDraft((prev) => (prev ? withItemManualMacros(prev, index, macros) : prev));
  }

  // Manual DB search for one dish («Другой вариант») — same source as the log
  // screen: online when AI is configured AND consented AT THE CURRENT
  // disclosure version (a stale consent falls back to the offline stub, the
  // same rule the parse paths follow).
  function onSearch(query: string): Promise<NutritionAlternative[]> {
    const consentCurrent =
      aiConsent &&
      !needsAiConsent({ aiFoodParseConsent: aiConsent, aiFoodParseConsentVersion: aiConsentVersion });
    return getFoodParser(consentCurrent).searchFoods(query, region);
  }

  function beginWrite(action: NonNullable<typeof writeAction>) {
    if (writeInFlight.current) return false;
    writeInFlight.current = true;
    setWriteAction(action);
    setSaveIssue(false);
    return true;
  }

  function endFailedWrite() {
    writeInFlight.current = false;
    setWriteAction(null);
  }

  function openDiary(targetDay: string, focusEntry?: number) {
    const state = navigation.getState();
    const previous = state && state.routes[state.index - 1];
    if (previous?.name === 'food/index') {
      const params = previous.params;
      const previousDay = parseDiaryDay(params && 'day' in params ? params.day : null) ?? localDayKey(new Date());
      if (previousDay === targetDay && focusEntry == null) router.back();
      else router.dismissTo(foodDiaryHref(targetDay, focusEntry));
    } else {
      router.replace(foodDiaryHref(targetDay, focusEntry));
    }
  }

  function returnAfterWrite(targetDay: string) {
    leavingAfterWrite.current = true;
    if (router.canGoBack()) router.back();
    else openDiary(targetDay);
  }

  async function onUpdate() {
    if (!db || !draft || !entry || entryId == null || !beginWrite('save')) return;
    try {
      // A changed day re-files the entry at the SAME clock time on the new day
      // (see [tsOnDay]) — an unchanged day never touches the stored ts.
      const origDay = localDayKey(entry.ts);
      await updateFoodEntry(db, entryId, {
        rawText: rawText.trim(),
        source: entry.source,
        draft,
        meal,
        ...(day && day !== origDay ? { ts: tsOnDay(entry.ts, day) } : {}),
      });
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      if (day && day !== origDay) {
        leavingAfterWrite.current = true;
        openDiary(day, entryId);
      } else returnAfterWrite(origDay);
    } catch {
      endFailedWrite();
      setSaveIssue(true);
    }
  }

  /// One tap: log this meal again as of NOW and return to the day list, where
  /// the fresh copy is visibly at the top — the numbers were confirmed once.
  async function onRepeat() {
    if (!db || entryId == null || !beginWrite('repeat')) return;
    try {
      await repeatFoodEntry(db, entryId);
      returnAfterWrite(localDayKey(new Date()));
    } catch {
      endFailedWrite();
      setSaveIssue(true);
    }
  }

  function onDelete() {
    if (writeInFlight.current) return;
    Alert.alert(t('food.deleteTitle'), t('food.deleteConfirm'), [
      { text: t('food.deleteCancel'), style: 'cancel' },
      {
        text: t('food.delete'),
        style: 'destructive',
        onPress: () => {
          if (!db || !entry || entryId == null || !beginWrite('delete')) return;
          void (async () => {
            try {
              await deleteFoodEntry(db, entryId);
              returnAfterWrite(localDayKey(entry.ts));
            } catch {
              endFailedWrite();
            }
          })();
        },
      },
    ]);
  }

  if (entryId == null || missingId === entryId) {
    return (
      <Screen>
        <View style={styles.missingEntry}>
          <Text style={[styles.hint, { color: theme.subtle }, theme.font.body]}>{t('food.entryGone')}</Text>
          <PrimaryButton label={t('food.openDiary')}
            onPress={() => openDiary(parseDiaryDay(sourceDay) ?? localDayKey(new Date()))} />
        </View>
      </Screen>
    );
  }
  if (!draft || entry?.id !== entryId) {
    return <Screen>{null}</Screen>;
  }

  return (
    <View style={[styles.layout, { backgroundColor: theme.background }]}>
      <Screen ref={scrollRef} keyboardDismissMode="none">
        {photoUri ? <Image source={{ uri: photoUri }} accessibilityLabel={t('food.photoPreview')} style={styles.mealPhoto} resizeMode="cover" onError={() => setPhotoUri(null)} /> : null}
        <Text style={[styles.label, { color: theme.subtle }, theme.font.body]}>{t('food.entryLabel')}</Text>
        <TextField value={rawText} onChangeText={setRawText} placeholder={t('food.untitled')} style={styles.titleInput} />

        <View style={styles.results}>
          {draft.items.length === 0 ? (
            <Text style={[styles.noItems, { color: theme.subtle }, theme.font.body]}>{t('food.entryNoItems')}</Text>
          ) : (
            draft.items.map((item, i) => (
              <ItemCard
                key={`${itemsGen}-${i}`}
                item={item}
                hideCalories={hideCalories}
                theme={theme}
                {...weightFieldProps(i, draft.items.length)}
                onGrams={(g) => onGrams(i, g)}
                onManualMacros={(m) => onManualMacros(i, m)}
                onSelectAlternative={(altIndex) => onSelectAlternative(i, altIndex)}
                onSearch={onSearch}
                onReplace={(alt) => onReplace(i, alt)}
                onRestoreOriginal={() => setDraft((prev) => prev ? withOriginalItemMatch(prev, i) : prev)}
                onRemove={() => onRemove(i)}
              />
            ))
          )}
        </View>

        {/* Meal total — the live sum being edited, so it leads big like each dish's
            eaten amount (mirrors the log screen's total hero). No micro breakdown:
            a stored entry carries no per-mineral data. */}
        {draft.items.length > 0 ? (
          <Card style={[styles.totalCard, { borderColor: theme.separator }]}>
            <Text style={[styles.totalLabel, { color: theme.subtle }, theme.font.body]}>{t('food.total')}</Text>
            <View style={styles.totalHeroRow}>
              <Text style={[styles.totalValue, { color: theme.text }, theme.font.bodySemiBold]}>
                {hideCalories ? draft.totals.prot : draft.totals.kcal}
              </Text>
              <Text style={[styles.totalUnit, { color: theme.subtle }, theme.font.body]}>
                {hideCalories
                  ? `${t('macros.protein').toLowerCase()} ${t('units.g')}`
                  : `${t('units.kcal')} · ${t('macros.protein')} ${draft.totals.prot} ${t('units.g')} · ${t('macros.fat')} ${draft.totals.fat} · ${t('macros.carbs')} ${draft.totals.carb}`}
              </Text>
              {draft.approximate ? <ApproxBadge theme={theme} label={t('food.approx')} /> : null}
            </View>
          </Card>
        ) : null}

        {/* Re-file the entry under another meal — fixes the clock's wrong guess
            (a late breakfast the day list had filed under «Обед»). */}
        {meal != null ? (
          <View style={styles.mealChips}>
            <MealChips value={meal} onChange={setMeal} />
          </View>
        ) : null}

        {/* …and under another DAY — the other half of re-filing («вчера забыл
            записать ужин»: log now, move here). The floor widens for an old entry
            so its own day stays reachable after a stray «›». */}
        {day && entry != null ? (
          <View style={styles.dayField}>
            <Text style={[styles.label, { color: theme.subtle }, theme.font.body]}>{t('food.editDay')}</Text>
            <DayNav
              value={day}
              onChange={setDay}
              backDays={Math.max(DAY_NAV_BACK_DAYS, daysAgo(localDayKey(entry.ts)))}
            />
          </View>
        ) : null}

        <Pressable
          onPress={() => void onRepeat()}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={t('food.repeatNow')}
          style={({ pressed }) => [styles.repeatBtn, { borderColor: theme.primary, opacity: pressed ? 0.6 : 1 }]}
        >
          <Text style={[styles.repeatText, { color: theme.primary }, theme.font.bodySemiBold]}>{t('food.repeatNow')}</Text>
        </Pressable>
        {/* Destructive + irreversible → the quietest control on the screen: a
            hairline outline and taupe text, not the coral it used to share with
            the primary/repeat actions. */}
        <Pressable
          onPress={onDelete}
          disabled={busy}
          style={({ pressed }) => [styles.deleteBtn, { borderColor: theme.separator, opacity: pressed ? 0.6 : 1 }]}
        >
          <Text style={[styles.deleteText, { color: theme.subtle }, theme.font.body]}>{t('food.delete')}</Text>
        </Pressable>
      </Screen>
      <View style={[styles.saveFooter, {
        borderTopColor: theme.separator,
        paddingHorizontal: width < 360 ? 18 : theme.spacing.page,
        paddingBottom: 12 + insets.bottom,
      }]}>
        <MealFooterTotal draft={draft} hideCalories={hideCalories} />
        <PrimaryButton
          label={t(writeAction === 'save' ? 'food.saving' : 'food.update')}
          onPress={onUpdate}
          disabled={busy}
          busy={writeAction === 'save'}
        />
        {saveIssue ? (
          <Text style={[styles.saveIssue, { color: theme.primary }, theme.font.bodyMedium]}>
            {t('food.saveFailed')}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  missingEntry: { gap: 16 },
  layout: { flex: 1 },
  saveFooter: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 10 },
  mealPhoto: { width: '100%', height: 190, borderRadius: 14, marginBottom: 18 },
  label: { fontSize: 12, marginBottom: 4 },
  titleInput: { marginBottom: 12 },
  // ItemCard spaces itself with its own marginBottom, so no gap here.
  results: { marginBottom: 2 },
  noItems: { fontSize: 13, marginTop: 4 },
  totalCard: { marginTop: 10, marginBottom: 4 },
  totalLabel: { fontSize: 12, marginBottom: 2 },
  totalHeroRow: { flexDirection: 'row', alignItems: 'baseline', flexWrap: 'wrap', gap: 8 },
  totalValue: { fontSize: 26 },
  totalUnit: { fontSize: 13, flexShrink: 1 },
  mealChips: { marginTop: 14 },
  dayField: { marginTop: 14 },
  saveIssue: { fontSize: 13, marginTop: 8, textAlign: 'center' },
  repeatBtn: { borderWidth: 1.5, borderRadius: 6, paddingVertical: 12, alignItems: 'center', marginTop: 10 },
  repeatText: { fontSize: 15 },
  deleteBtn: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 6, paddingVertical: 12, alignItems: 'center', marginTop: 10 },
  deleteText: { fontSize: 14 },
  hint: { fontSize: 13, textAlign: 'center', marginTop: 20 },
});
