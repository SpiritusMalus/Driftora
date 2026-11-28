import { formatInt } from '@/lib/core/format';
import { Ionicons } from '@expo/vector-icons';
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Alert, Pressable, type ScrollView, StyleSheet, Text, View } from 'react-native';

import { RecentFoodList } from '@/components/food/RecentFoodList';
import { FoodTodayWidget } from '@/components/home/FoodTodayWidget';
import { Card } from '@/components/ui/Card';
import { DAY_NAV_BACK_DAYS, DayNav } from '@/components/ui/DayNav';
import { FillBar } from '@/components/ui/FillBar';
import { Screen } from '@/components/ui/Screen';
import {
  dayBudgetKcal,
  macrosWithEarned,
  restingPlan,
  stepsEarnedKcal,
  stepsOutsideWorkouts,
} from '@/lib/core/insights/bodyMetrics';
import { useDatabase } from '@/lib/core/db/DatabaseProvider';
import {
  confirmFoodEntry,
  deleteFoodEntry,
  listEntriesForDay,
  listItemsForEntries,
  microDonor,
  repeatFoodEntry,
  sweepStalePendingEntries,
  todayMacroTotals,
  todayMicroTotals,
  type MicroDonorCallout,
  type MicroTotals,
} from '@/lib/core/db/food';
import {
  retryParse,
  runningParseEntryIds,
  subscribeBackgroundParses,
} from '@/lib/core/services/backgroundParses';
import { loadFoodPhotoUris } from '@/lib/core/db/foodPhotos';
import { syncDayHealth } from '@/lib/core/db/healthSync';
import { ensureSettings } from '@/lib/core/db/settings';
import { typicalSteps } from '@/lib/core/db/steps';
import { latestWeight } from '@/lib/core/db/weight';
import { todayWorkoutKcal } from '@/lib/core/db/workouts';
import { useAppActiveEffect } from '@/lib/core/services/appActive';
import { getHealthService } from '@/lib/core/services/healthProvider';
import { fiberTargetG } from '@/lib/core/insights/fiberTarget';
import { dailyMicroNorms, type MicroRow } from '@/lib/core/insights/microNutrients';
import { groupEntriesByMeal } from '@/lib/core/insights/mealType';
import type { FoodEntry, FoodItem } from '@/lib/core/db/schema';
import type { Sex } from '@/lib/core/insights/bodyMetrics';
import { daysAgo, formatDayTitle, localDayKey, parseDayKey, tsOnDay } from '@/lib/i18n/formatDay';
import { foodEntryHref, parseDiaryDay, parseFoodEntryId } from '@/lib/navigation/food';
import { type Theme, useTheme } from '@/lib/theme/theme';

/// The user's daily КБЖУ goal, shown only when it was DELIBERATELY set (the
/// untouched 2000/120/70/200 defaults are not a goal) and the app isn't paused.
interface DayGoal {
  kcal: number;
  /// «База + заработал»: the tempo's deficit base (may sit below the healthy
  /// day-minimum) and that minimum — the day target is assembled with
  /// [dayBudgetKcal], so earned movement re-opens the chosen deficit. The
  /// frozen manual-targets fallback uses kcal as the base with no minimum.
  baseKcal: number;
  minDayKcal: number;
  prot: number;
  fat: number;
  carb: number;
  hideCalories: boolean;
}

/// Today's logged food, newest first. Lands here after a save (so the entry is
/// visibly there, not lost to a back-to-Home), and each row opens the
/// view/edit/delete detail. The button adds a new entry via the log screen;
/// the ↻ on a row re-logs that meal right now (numbers were confirmed once).
export default function FoodDayScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const router = useRouter();
  const db = useDatabase();
  // Which day the screen is showing — today by default, walked with the same
  // DayNav as the log screen and the workout card («хочу переключиться на
  // любую дату и чтобы меню было как в сегодняшней», device 2026-08-25). On a
  // past day everything below the switcher keeps working — the list, edit ✎,
  // repeat ↻ (lands on THAT day), delete ✕, and «Добавить» opens the log
  // screen already aimed at the day. Only the live budget card steps aside:
  // a past day's target can't be honestly reconstructed, so it shows the
  // day's eaten facts instead.
  const { day: dayParam, focusEntry: focusParam } = useLocalSearchParams<{ day?: string; focusEntry?: string }>();
  const today = localDayKey(new Date());
  const day = parseDiaryDay(dayParam, today) ?? today;
  const isToday = day === today;
  const scrollRef = useRef<ScrollView>(null);
  const contentRef = useRef<View>(null);
  const focusEntry = parseFoodEntryId(focusParam);
  const focusKey = focusEntry == null ? null : `${day}:${focusEntry}`;
  const pendingFocus = useRef(focusKey);

  useLayoutEffect(() => {
    // A different calendar day starts at its header. Returning from a detail
    // leaves this native ScrollView and its position in the stack.
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [day]);
  useLayoutEffect(() => {
    pendingFocus.current = focusKey;
  }, [focusKey]);

  function revealEntry(row: View) {
    const scroll = scrollRef.current;
    const content = contentRef.current;
    if (!focusKey || pendingFocus.current !== focusKey || !scroll || !content) return;
    row.measureLayout(content, (_x, y) => {
      if (pendingFocus.current !== focusKey || scrollRef.current !== scroll) return;
      pendingFocus.current = null;
      scroll.scrollTo({ y: Math.max(0, y - 12), animated: false });
    });
  }

  const [loadedDay, setLoadedDay] = useState<string>();
  const dayLoaded = loadedDay === day;
  const [hideCalories, setHideCalories] = useState(false);
  const [entries, setEntries] = useState<FoodEntry[] | null>(null);
  const [photoUris, setPhotoUris] = useState<Record<number, string>>({});
  useEffect(() => {
    let active = true;
    if (!db || !entries) return;
    void loadFoodPhotoUris(db, entries.map((entry) => entry.id))
      .then((photos) => { if (active) setPhotoUris(photos); })
      .catch(() => { if (active) setPhotoUris({}); });
    return () => { active = false; };
  }, [db, entries]);
  const [totals, setTotals] = useState<{ kcal: number; proteinG: number; fatG: number; carbG: number } | null>(null);
  const [goal, setGoal] = useState<DayGoal | null>(null);
  const [micros, setMicros] = useState<MicroTotals | null>(null);
  const [sex, setSex] = useState<'' | Sex>('');
  const [openMicros, setOpenMicros] = useState(false);
  // Active calories in today's logged workouts —
  // read straight from the DB; the workout log itself lives on «Активность» now.
  const [workoutRawKcal, setWorkoutRawKcal] = useState(0);
  // «Base + earned»: today's step count and the kcal it EARNED (added on top of
  // the deficit base). Shown as a transparent «база + шаги + тренировки» sum.
  // Until today's steps are entered, the count is a FORECAST from the median of
  // recent days («как обычно») — flagged so the target reads as ≈.
  const [stepsToday, setStepsToday] = useState(0);
  const [stepsEarned, setStepsEarned] = useState(0);
  const [stepsForecast, setStepsForecast] = useState(false);
  // Mid-day planning: the user's USUAL day (median steps) and what it would
  // earn. Until now this only fed the morning forecast — the moment the first
  // real sync landed (2 100 шагов к 10 утра) the budget dropped to «пока
  // заработано», and the person who walks 10 000 every day read a low number
  // all day. The projection line keeps the honest fact primary and shows the
  // usual-day budget beside it (owner request 2026-08-26).
  const [usualStepsCount, setUsualStepsCount] = useState<number | null>(null);
  const [usualStepsEarned, setUsualStepsEarned] = useState(0);
  // Steps removed from the pricing because they fell inside imported workout
  // windows — shown in the breakdown so the reduction is visible, not silent.
  const [workoutStepsCut, setWorkoutStepsCut] = useState(0);
  // «Добавлено ещё раз ✓» after a one-tap repeat; cleared after a moment.
  const [repeatAck, setRepeatAck] = useState<string | null>(null);
  const ackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Unfold-in-place (device feedback 2026-08-17: «нажал — и показалось КБЖУ на
  // каждый ингредиент»): which day rows are open, and every entry's stored item
  // breakdown, fetched in ONE query per reload so an open row survives a
  // refresh with fresh numbers. Editing moved to an explicit link inside the
  // unfolded body — the row tap now folds/unfolds.
  const [openIds, setOpenIds] = useState<Set<number>>(new Set());
  const [itemsByEntry, setItemsByEntry] = useState<Map<number, FoodItem[]>>(new Map());

  useEffect(
    () => () => {
      if (ackTimer.current) clearTimeout(ackTimer.current);
    },
    [],
  );

  // Monotonic reload ticket. The two reload paths finish at very different
  // speeds (the today path syncs health — seconds; a past day is three local
  // queries — instant), so switching the day mid-flight would let the SLOW
  // earlier reload land last and repaint the screen with the wrong day's data
  // under the DayNav's new label. Only the newest ticket may commit state.
  const reloadSeq = useRef(0);

  const reload = useCallback(async () => {
    if (!db) return;
    const seq = ++reloadSeq.current;
    // A past day skips the live-budget machinery entirely: no health sync (the
    // sync is today's), no goal card. Just the day's facts — entries, totals,
    // micros — loaded by the same queries with the day's date.
    if (day !== localDayKey(new Date())) {
      const date = parseDayKey(day);
      if (!date) return;
      // A yesterday's «разбирается…» orphan (killed process) must still turn
      // retry-visible here — the sweep is day-agnostic and cheap.
      await sweepStalePendingEntries(db, undefined, runningParseEntryIds());
      const settings = await ensureSettings(db);
      const [list, tot, mic] = await Promise.all([
        listEntriesForDay(db, date),
        todayMacroTotals(db, date),
        todayMicroTotals(db, date),
      ]);
      const items = await listItemsForEntries(db, list.map((e) => e.id));
      if (seq !== reloadSeq.current) return;
      setHideCalories(settings.hideCalories);
      setSex(settings.sex);
      setEntries(list);
      setItemsByEntry(items);
      setTotals(tot);
      setMicros(mic);
      setGoal(null);
      setLoadedDay(day);
      return;
    }
    // Health is SYNCED here, not just read: this screen is where the budget
    // lives, and the stored rows only refreshed on a Home focus — with the
    // automatic count (Health Connect) the number went stale for hours and the
    // budget «не менялся». A manual entry stays sticky inside syncDaySteps.
    // Order matters: settings (the extended flag) → sync (may import today's
    // watch sessions) → ONLY THEN todayWorkoutKcal, or the budget misses the
    // sessions imported a moment ago.
    // Orphaned «разбирается…» rows from a killed process become retry-visible
    // 'failed' before the list renders — they can never finish on their own.
    // …except the ones THIS process is parsing right now (a live retry of an
    // old row would be swept back to 'failed' mid-upload otherwise).
    await sweepStalePendingEntries(db, undefined, runningParseEntryIds());
    const settings = await ensureSettings(db);
    const health = await syncDayHealth(db, getHealthService(), new Date(), settings.healthImportExtended, settings.healthImportWorkouts);
    const todaySteps = health.steps;
    const [list, tot, mic, usualSteps, weightRow, workoutKcal] = await Promise.all([
      listEntriesForDay(db),
      todayMacroTotals(db),
      todayMicroTotals(db),
      typicalSteps(db),
      latestWeight(db),
      todayWorkoutKcal(db),
    ]);
    const items = await listItemsForEntries(db, list.map((e) => e.id));
    // The day switched while this (slow — health sync) pass was in flight: the
    // newer reload owns the screen, landing late would repaint it with today.
    if (seq !== reloadSeq.current) return;
    setEntries(list);
    setItemsByEntry(items);
    setTotals(tot);
    setMicros(mic);
    setSex(settings.sex);
    setHideCalories(settings.hideCalories);
    setWorkoutRawKcal(workoutKcal);
    // «Base + earned» budget: the goal card shows a RESTING base (maintenance at
    // the sedentary factor, goal-adjusted) and adds today's earned activity — steps
    // and workouts — ON TOP, transparently. So more movement always raises the day,
    // never lowers it, and activity is never double-counted. Falls back to the
    // frozen applied target when the profile can't compute a plan (manual КБЖУ).
    const base = restingPlan(
      {
        sex: settings.sex,
        birthYear: settings.birthYear,
        heightCm: settings.heightCm,
        activityLevel: settings.activityLevel,
        bodyFatPct: settings.bodyFatPct,
        waistCm: settings.waistCm,
        bmrFactor: settings.bmrFactor,
      },
      weightRow?.weightKg ?? 0,
      settings.goalMode,
      new Date(),
      settings.goalWeightKg,
      settings.deficitTempo,
    );
    const goalActive = settings.targetsSetAt != null && !settings.paused;
    // Morning-planning honesty: before today's steps exist the budget stands
    // on the median of your recent recorded days («как обычно»), marked as a
    // forecast — the synced/entered fact replaces it the moment it exists.
    const effectiveSteps = todaySteps ?? usualSteps ?? 0;
    // Steps PRICED by the budget: today's count minus the union of imported
    // workout windows (that movement already earns as workout kcal — pricing
    // it again would double-count a watch-tracked run). Forecast days have no
    // windows; display keeps the raw count, the cut is shown separately.
    const pricedSteps =
      todaySteps != null ? stepsOutsideWorkouts(todaySteps, health.workoutSteps) : effectiveSteps;
    setStepsToday(effectiveSteps);
    setWorkoutStepsCut(todaySteps != null ? Math.min(health.workoutSteps, todaySteps) : 0);
    setStepsForecast(todaySteps == null && usualSteps != null);
    setStepsEarned(stepsEarnedKcal(pricedSteps, weightRow?.weightKg ?? 0));
    setUsualStepsCount(usualSteps);
    setUsualStepsEarned(usualSteps != null ? stepsEarnedKcal(usualSteps, weightRow?.weightKg ?? 0) : 0);
    // The progress card needs a deliberate goal AND an unpaused app — otherwise
    // it would pressure with an arbitrary default, which this app never does.
    setGoal(
      goalActive && base != null
        ? {
            kcal: base.kcal,
            baseKcal: base.baseKcal,
            minDayKcal: base.minDayKcal,
            prot: base.prot,
            fat: base.fat,
            carb: base.carb,
            hideCalories: settings.hideCalories,
          }
        : goalActive && settings.targetKcal > 0
          ? {
              kcal: settings.targetKcal,
              baseKcal: settings.targetKcal,
              minDayKcal: 0,
              prot: settings.targetProteinG,
              fat: settings.targetFatG,
              carb: settings.targetCarbG,
              hideCalories: settings.hideCalories,
            }
          : null,
    );
    setLoadedDay(day);
  }, [db, day]);

  useFocusEffect(
    useCallback(() => {
      let active = true;
      void (async () => {
        if (!active) return;
        await reload();
      })();
      return () => {
        active = false;
      };
    }, [reload]),
  );

  // Returning from the background must refresh the budget too — focus effects
  // only re-fire on in-app navigation, and this screen is often the one the
  // app resumes on.
  useAppActiveEffect(() => void reload());

  // A background parse settling while this screen is visible surfaces at once —
  // the «разбирается…» row becomes the real meal without a manual refresh.
  useEffect(() => subscribeBackgroundParses(() => void reload()), [reload]);

  // Ref, not state: the ack below is the visible feedback — this only has to
  // stop a double-tap on ↻ from writing the same meal twice.
  const repeatingRef = useRef(false);
  async function onRepeat(id: number) {
    if (!db || repeatingRef.current) return;
    repeatingRef.current = true;
    try {
      // On a past day ↻ re-logs the meal INTO that day (current clock time
      // moved onto it — the log screen's idiom), because the whole screen is
      // that day's menu; a copy quietly landing on today would look lost.
      const newId = await repeatFoodEntry(db, id, isToday ? new Date() : tsOnDay(new Date(), day));
      if (newId == null) return;
      await reload();
      setRepeatAck(t('food.repeated'));
      if (ackTimer.current) clearTimeout(ackTimer.current);
      ackTimer.current = setTimeout(() => setRepeatAck(null), 2500);
    } finally {
      repeatingRef.current = false;
    }
  }

  /// Quick ✕ on a day row — an accidental quick-pick/repeat shouldn't take a
  /// trip into the detail screen to undo. Same confirm as the detail delete:
  /// one habitual tap must not silently erase data.
  /// Tap on a failed background parse: rerun it while this process still holds
  /// the photo; after a restart the shot is gone (never persisted) — say so.
  async function onRetryParse(id: number) {
    if (!db) return;
    const ok = await retryParse(db, id);
    if (!ok) {
      Alert.alert(t('food.bg.reshootTitle'), t('food.bg.reshoot'));
      return;
    }
    await reload();
  }

  /// Fold/unfold a day row in place. Unfolding an adopted-but-unreviewed parse
  /// IS the review now — the breakdown is exactly what there is to check — so
  /// the «≈ проверьте» pill rests here just like it does on the detail screen.
  function onToggleRow(e: FoodEntry) {
    setOpenIds((prev) => {
      const next = new Set(prev);
      if (next.has(e.id)) next.delete(e.id);
      else next.add(e.id);
      return next;
    });
    if (db && !e.confirmed && e.parseStatus == null && !openIds.has(e.id)) {
      void confirmFoodEntry(db, e.id);
      setEntries((prev) =>
        prev ? prev.map((x) => (x.id === e.id ? { ...x, confirmed: true } : x)) : prev,
      );
    }
  }

  function onDelete(id: number) {
    Alert.alert(t('food.deleteTitle'), t('food.deleteConfirm'), [
      { text: t('food.deleteCancel'), style: 'cancel' },
      {
        text: t('food.delete'),
        style: 'destructive',
        onPress: () => {
          if (!db) return;
          void (async () => {
            await deleteFoodEntry(db, id);
            await reload();
          })();
        },
      },
    ]);
  }

  function renderDayProgress(detailsOnly = false) {
    if (!dayLoaded || !isToday || goal == null || totals == null) return null;
    return (
        <DayProgress
          detailsOnly={detailsOnly}
          goal={goal}
          totals={totals}
          workoutKcalRaw={workoutRawKcal}
          steps={stepsToday}
          stepsEarned={stepsEarned}
          stepsForecast={stepsForecast}
          usualSteps={usualStepsCount}
          usualStepsEarned={usualStepsEarned}
          workoutStepsCut={workoutStepsCut}
          fiberG={micros?.fiberG}
          theme={theme}
        />
    );
  }

  return (
    <Screen ref={scrollRef}>
      <Stack.Screen options={{
        title: isToday ? t('food.todayTitle') : t('food.dayTitle', { day: formatDayTitle(day, t) }),
        headerRight: () => (
          <Pressable accessibilityRole="button" accessibilityLabel={t('food.add')}
            onPress={() => router.push(isToday ? '/food/log' : `/food/log?day=${day}`)}
            style={({ pressed }) => [styles.headerAdd, { opacity: pressed ? 0.6 : 1 }]}
          ><Ionicons name="add" size={27} color={theme.primary} /></Pressable>
        ),
      }} />
      <View ref={contentRef} collapsable={false}>
        {/* Which day this menu is about. Not today → the whole screen becomes
            that day's: the list below, ✎/↻/✕ on its rows, and «Добавить» opens
            the log screen already aimed at the day. */}
        <DayNav value={day} onChange={(day) => router.setParams({ day, focusEntry: '' })}
          backDays={Math.max(DAY_NAV_BACK_DAYS, daysAgo(day))} style={styles.dayNav} />
        {!isToday ? (
          <Text style={[styles.dayHint, { color: theme.subtle }, theme.font.body]}>
            {t('food.dayListHint')}
          </Text>
        ) : null}
        {repeatAck ? (
          <Text style={[styles.repeatAck, { color: theme.accent }, theme.font.bodyMedium]}>{repeatAck}</Text>
        ) : null}

        {dayLoaded && (!isToday || goal == null) && totals != null ? (
          <FoodTodayWidget
            kcal={totals.kcal} targetKcal={0} hideCalories={hideCalories}
            showNoGoalMessage={isToday}
            prot={totals.proteinG} targetProt={0}
            fat={totals.fatG} targetFat={0} carb={totals.carbG} targetCarb={0}
          />
        ) : null}

        {renderDayProgress()}

        {db == null ? (
          <Text style={[styles.hint, { color: theme.subtle }, theme.font.body]}>{t('food.dbUnavailable')}</Text>
        ) : !dayLoaded || entries == null ? (
          <ActivityIndicator color={theme.primary} style={styles.loading} />
        ) : entries.length === 0 ? (
          <Text style={[styles.hint, { color: theme.subtle }, theme.font.body]}>
            {t(isToday ? 'food.emptyDay' : 'history.emptyDay')}
          </Text>
        ) : (
          <>
            <RecentFoodList
              entries={entries} photoUris={photoUris} hideCalories={hideCalories}
              expandedIds={openIds}
              focusedEntryId={focusEntry ?? undefined}
              onFocusedEntryLayout={revealEntry}
              onOpenEntry={(entry) => {
                if (entry.parseStatus === 'failed') void onRetryParse(entry.id);
                else if (entry.parseStatus == null) onToggleRow(entry);
              }}
              onEdit={(entry) => router.push(foodEntryHref(entry.id, day))}
              onRepeat={(entry) => void onRepeat(entry.id)}
              onDelete={(entry) => onDelete(entry.id)}
              renderExpanded={(entry) => <EntryItems items={itemsByEntry.get(entry.id) ?? []} theme={theme} hideCalories={hideCalories} />}
            />
            <View style={styles.mealTotals}>
              {groupEntriesByMeal(entries).map((group) => (
                <View key={group.type} style={[styles.mealHead, { borderBottomColor: theme.separator }]}>
                  <View style={styles.mealHeadTop}>
                    <Text style={[styles.mealName, { color: theme.text }, theme.font.bodySemiBold]}>{t(`food.meal.${group.type}`)}</Text>
                    {!hideCalories ? <Text style={[styles.mealSum, { color: theme.subtle }, theme.font.body]}>{formatInt(Math.round(group.entries.reduce((sum, entry) => sum + entry.kcal, 0)))} {t('units.kcal')}</Text> : null}
                  </View>
                  <Text style={[styles.mealMacros, { color: theme.subtle }, theme.font.body]}>
                    {t('macros.protShort')} {formatInt(Math.round(group.entries.reduce((sum, entry) => sum + entry.proteinG, 0)))} · {t('macros.fatShort')} {formatInt(Math.round(group.entries.reduce((sum, entry) => sum + entry.fatG, 0)))} · {t('macros.carbShort')} {formatInt(Math.round(group.entries.reduce((sum, entry) => sum + entry.carbG, 0)))} {t('units.g')}
                  </Text>
                </View>
              ))}
            </View>
          </>
        )}
        {renderDayProgress(true)}
        {dayLoaded && db != null && entries != null && entries.length > 0 && micros != null ? (
          <MicroDay
            micros={micros}
            sex={sex}
            open={openMicros}
            onToggle={() => setOpenMicros((v) => !v)}
            onOpenEntry={(id) => router.push(foodEntryHref(id, day))}
            theme={theme}
          />
        ) : null}
      </View>

    </Screen>
  );
}

/// The day against the deliberately-set goal. Calm by design: an amber
/// «в плане ✓» when under, a neutral sentence when over — never red, and no
/// kcal row at all under «спрятать калории».
function DayProgress({
  detailsOnly = false,
  goal,
  totals,
  workoutKcalRaw,
  steps,
  stepsEarned,
  stepsForecast,
  usualSteps,
  usualStepsEarned,
  workoutStepsCut,
  fiberG,
  theme,
}: {
  detailsOnly?: boolean;
  goal: DayGoal;
  totals: { kcal: number; proteinG: number; fatG: number; carbG: number };
  workoutKcalRaw: number;
  /// The day's fibre, grams — lives in the micro blob, not a column, so it
  /// arrives separately from `totals`. Undefined until the day's micros load.
  fiberG?: number;
  steps: number;
  stepsEarned: number;
  stepsForecast: boolean;
  /// Median of recent recorded days (null when < 3 days of history) and the
  /// kcal it would earn — powers the mid-day «обычно у вас…» projection line.
  usualSteps: number | null;
  usualStepsEarned: number;
  workoutStepsCut: number;
  theme: Theme;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  // «Base + earned» budget, shown as a transparent sum: the deficit base (what
  // the chosen tempo asks for) plus today's steps and workouts ON TOP — never
  // below the healthy day-minimum. Movement always raises the day and re-opens
  // the chosen deficit; only a zero-movement day rests at the minimum.
  const stepsAdd = Math.max(0, stepsEarned);
  const workoutAdd = Math.round(Math.max(0, workoutKcalRaw));
  const target = dayBudgetKcal(goal.baseKcal, goal.minDayKcal, stepsAdd + workoutAdd);
  // The resting number the day starts from: the deficit base, floored at the
  // healthy day-minimum. Earned movement is shown adding ON TOP of it, so the
  // «покой N · шаги +N» sum always matches the target and any walking moves the
  // number (device feedback 2026-07-13: earned kcal no longer vanish into the
  // base→floor gap).
  const restingShown = Math.max(goal.baseKcal, goal.minDayKcal);
  // A forecast only makes the target «≈» when it actually moves the number.
  const approx = stepsForecast && stepsAdd > 0;
  // Hero figure: what's still left of the budget, or — when over — how much
  // above plan. Both stay non-negative; the label switches, never a red number.
  // The visible breakdown: «покой N · шаги +N · тренировки +N». When imported
  // workout windows removed steps from the pricing, the steps part says so —
  // the reduction must be visible, never silent.
  const parts = [t('food.day.restBase', { kcal: restingShown })];
  if (stepsAdd > 0)
    parts.push(
      t(
        stepsForecast
          ? 'food.day.stepsForecastPart'
          : workoutStepsCut > 0
            ? 'food.day.stepsPartCut'
            : 'food.day.stepsPart',
        { kcal: stepsAdd, steps, cut: workoutStepsCut },
      ),
    );
  else if (workoutStepsCut > 0 && steps > 0 && !stepsForecast)
    // Every priced step fell inside workouts (or under the baseline) — name
    // the cut instead of silently dropping the steps part.
    parts.push(t('food.day.stepsAllInWorkouts', { cut: workoutStepsCut }));
  if (workoutAdd > 0) parts.push(t('food.day.workoutsPart', { kcal: workoutAdd }));
  // Device feedback 2026-07-10: «не понял, почему цифра такая низкая». With no
  // movement logged yet the breakdown used to hide — exactly when the "steps
  // and workouts raise this number" explanation is needed most. Now the sum is
  // always visible and a zero-movement day gets the explicit line (tappable —
  // it leads to «Активность», where both feeders live).
  const noMovementYet = stepsAdd === 0 && workoutAdd === 0;
  // Automatic steps ARE flowing but sit under the ~3000 already covered by the
  // base — without saying so, «шаги подключились, а калории не меняются»
  // (device feedback 2026-07-12). Real counts only: a forecast below the
  // baseline stays on the generic no-movement line.
  const stepsBelowBase = noMovementYet && steps > 0 && !stepsForecast;
  // Mid-day PROJECTION, kept apart from the fact: once real steps replace the
  // morning forecast, the budget honestly shows only what's earned so far —
  // and a person who walks 10 000 every day reads a low number until evening.
  // While today still trails their usual median, one quiet line says what the
  // usual day comes to. Same formula as the budget itself, never mixed into
  // the target: the fact stays primary, the projection stays labelled.
  const usualProjection =
    !stepsForecast && usualSteps != null && usualStepsEarned > stepsAdd
      ? dayBudgetKcal(goal.baseKcal, goal.minDayKcal, usualStepsEarned + workoutAdd)
      : null;
  // Macro targets follow the RAISED budget, not just the resting plan: earned
  // kcal land in fat/carbs by the plan's own 30% fat-energy rule, protein stays
  // per-kilogram (device feedback 2026-08-17: «когда увеличивается калораж —
  // не двигается БЖУ»). So the macro row and the kcal hero above always tell
  // the same story about the same day.
  const dayMacros = macrosWithEarned(goal, stepsAdd + workoutAdd);
  // Fibre joins the macro rows only once the day actually has a figure: most
  // entries logged before fibre was tracked carry none, and a confident «0 г»
  // under a goal would read as "you ate no fibre" when the truth is "we don't
  // know". Target scales with the budget (docs/nutrition-science.md §5).
  return detailsOnly ? (
    <View style={styles.budgetDetails}>
      {fiberG != null && fiberG > 0 ? <Text style={[styles.dayWorkout, theme.font.body, { color: theme.subtle }]}>{t('macros.fiber')} {formatInt(Math.round(fiberG))}/{formatInt(fiberTargetG(target))} {t('units.g')}</Text> : null}
      {!goal.hideCalories ? <>
        <Text style={[styles.dayWorkout, { color: theme.subtle }, theme.font.body]}>{parts.join(' · ')}</Text>
        {usualProjection != null ? <Text style={[styles.dayWorkout, { color: theme.subtle }, theme.font.body]}>{t('food.day.usualProjection', { steps: formatInt(usualSteps ?? 0), kcal: usualProjection })}</Text> : null}
        {noMovementYet ? <Pressable accessibilityRole="button" onPress={() => router.push('/workout')} hitSlop={6}>
          <Text style={[styles.dayWorkout, { color: theme.subtle }, theme.font.body]}>
            {stepsBelowBase ? t('food.day.stepsBelowBase', { steps }) : t('food.day.noMovement')}{' '}
            <Text style={[styles.dayMoveLink, { color: theme.primary }]}>{t('food.day.noMovementCta')}</Text>
          </Text>
        </Pressable> : null}
        <Pressable accessibilityRole="button" onPress={() => router.push('/more/how-it-works')} hitSlop={6}>
          <Text style={[styles.dayHowLink, { color: theme.subtle }, theme.font.body]}>{t('food.day.how')}</Text>
        </Pressable>
      </> : null}
    </View>
  ) : (
    <View style={styles.dayCard}>
      <FoodTodayWidget
        kcal={totals.kcal} targetKcal={target} targetApprox={approx} hideCalories={goal.hideCalories}
        prot={totals.proteinG} targetProt={dayMacros.prot}
        fat={totals.fatG} targetFat={dayMacros.fat}
        carb={totals.carbG} targetCarb={dayMacros.carb}
      />
    </View>
  );
}

/// The unfolded body of a day row: the meal's stored breakdown, one line of
/// numbers PER INGREDIENT (device feedback 2026-08-17: «нажал — и показалось
/// КБЖУ на каждый ингредиент»). Honest when there's nothing to unfold: a meal
/// logged as a single figure says so instead of rendering an empty hole.
/// Editing lives on the row header's always-visible pencil — a link down here
/// proved easy to miss (device feedback 2026-08-17, second pass).
function EntryItems({ items, theme, hideCalories }: { items: FoodItem[]; theme: Theme; hideCalories: boolean }) {
  const { t } = useTranslation();
  return (
    <View style={[styles.itemsBody, { borderTopColor: theme.separator }]}>
      {items.length === 0 ? (
        <Text style={[styles.itemsEmpty, { color: theme.subtle }, theme.font.body]}>
          {t('food.items.empty')}
        </Text>
      ) : (
        items.map((it) => (
          <View key={it.id} style={styles.itemRow}>
            <Text style={[styles.itemName, { color: theme.text }, theme.font.body]}>
              {it.name}
              {it.qtyG != null && it.qtyG > 0 ? (
                <Text style={{ color: theme.subtle }}>
                  {' '}
                  · {Math.round(it.qtyG)} {t('units.g')}
                </Text>
              ) : null}
            </Text>
            <Text style={[styles.itemMacros, { color: theme.subtle }, theme.font.body]}>
              {!hideCalories ? `${Math.round(it.kcal)} ${t('units.kcal')} · ` : null}
              {t('macros.protShort')} {Math.round(it.proteinG)} ·{' '}
              {t('macros.fatShort')} {Math.round(it.fatG)} · {t('macros.carbShort')} {Math.round(it.carbG)}{' '}
              {t('units.g')}
            </Text>
          </View>
        ))
      )}
    </View>
  );
}

/// The day's micronutrient intake against the reference norms, with a fill bar
/// per nutrient (norm tick + upper-limit tick). Honest by construction: a bar
/// appears ONLY for nutrients the day's foods actually measured — nothing is
/// shown as zero-when-unknown, and the coverage line says how many meals had
/// data at all. Collapsed by default so it never crowds the day view.
function MicroDay({
  micros,
  sex,
  open,
  onToggle,
  onOpenEntry,
  theme,
}: {
  micros: MicroTotals;
  sex: '' | Sex;
  open: boolean;
  onToggle: () => void;
  onOpenEntry: (id: number) => void;
  theme: Theme;
}) {
  const { t } = useTranslation();
  // Alongside each intake: the donor call-out — the one meal carrying most of an
  // anomalous sum (see [microDonor]). Null on normal days, so nothing extra renders.
  const measured = dailyMicroNorms(sex)
    .map((row) => ({ row, intake: microIntake(micros, row), donor: microDonor(micros, row) }))
    .filter((x): x is { row: MicroRow; intake: number; donor: MicroDonorCallout | null } => x.intake != null);
  const summary = measured.length > 0 ? t('food.micros.count', { n: measured.length }) : t('food.micros.none');
  const anyDonor = measured.some((x) => x.donor != null);

  return (
    <Card variant="section" style={styles.dayCard}>
      <Pressable onPress={onToggle} style={styles.microHead} hitSlop={6}>
        {/* Title shrinks, counter never wraps — «измерено: 8» used to fold into a
            per-letter column when the long title ate the row (device screenshot). */}
        <Text
          style={[styles.dayTitle, styles.microTitle, { color: theme.text }, theme.font.bodySemiBold]}
          numberOfLines={1}
        >
          {t('food.micros.title')}
        </Text>
        <Text style={[styles.microSummary, { color: theme.subtle }, theme.font.body]} numberOfLines={1}>
          {summary}
        </Text>
        <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={16} color={theme.tertiary} />
      </Pressable>
      {open ? (
        measured.length === 0 ? (
          <Text style={[styles.microNote, { color: theme.subtle }, theme.font.body]}>{t('food.micros.empty')}</Text>
        ) : (
          <View style={styles.microBody}>
            <Text style={[styles.microNote, { color: theme.subtle }, theme.font.body]}>
              {t('food.micros.coverage', { withData: micros.entriesWithData, total: micros.entriesTotal })}
            </Text>
            {sex !== 'male' && sex !== 'female' ? (
              <Text style={[styles.microNote, { color: theme.subtle }, theme.font.body]}>{t('food.micros.needSex')}</Text>
            ) : null}
            {(['vitamin', 'mineral'] as const).map((group) => {
              const rows = measured.filter((x) => x.row.group === group);
              if (rows.length === 0) return null;
              return (
                <View key={group} style={styles.microGroup}>
                  <Text style={[styles.microGroupHeading, { color: theme.subtle }, theme.font.bodySemiBold]}>
                    {t(`micros.groups.${group}`)}
                  </Text>
                  {rows.map(({ row, intake, donor }) => {
                    const pct = row.value > 0 ? Math.round((intake / row.value) * 100) : 0;
                    return (
                      <View key={row.key} style={styles.microRow}>
                        <View style={styles.microRowHead}>
                          <Text style={[styles.microName, { color: theme.text }, theme.font.body]}>
                            {t(`micros.name.${row.key}`)}
                          </Text>
                          <Text style={[styles.microVal, { color: theme.subtle }, theme.font.body]}>
                            {fmtIntake(row, intake)} {t(`micros.unit.${row.unit}`)} ·{' '}
                            {t('food.micros.ofNorm', { pct })}
                          </Text>
                        </View>
                        <FillBar value={intake} min={row.value} max={row.limit} thickness={8} />
                        {/* An outlier percentage names its meal: quiet line, the
                            name is the link into the entry card («Как в базе» +
                            «Другой вариант» live there — a mismatched DB row is
                            fixed at the source, not feared at the sum). */}
                        {donor != null ? (
                          <Pressable
                            onPress={() => onOpenEntry(donor.entryId)}
                            hitSlop={6}
                            accessibilityRole="button"
                          >
                            <Text
                              style={[styles.microDonor, { color: theme.subtle }, theme.font.body]}
                              numberOfLines={1}
                            >
                              {t('food.micros.donorLead')}{' '}
                              <Text style={[styles.microDonorName, { color: theme.primary }]}>
                                {t('food.micros.donorName', { name: donor.rawText || t('food.untitled') })}
                              </Text>
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              );
            })}
            {/* Only on anomaly days (some bar shows a donor): what the tap leads
                to and why the number may simply be a wrong DB match. */}
            {anyDonor ? (
              <Text style={[styles.microNote, { color: theme.subtle }, theme.font.body]}>
                {t('food.micros.donorHint')}
              </Text>
            ) : null}
            <Text style={[styles.microNote, { color: theme.subtle }, theme.font.body]}>
              {t('food.micros.coverageNote')}
            </Text>
            <Text style={[styles.microNote, { color: theme.subtle }, theme.font.body]}>{t('food.micros.normsHint')}</Text>
            {/* Where the norms come from and who they are for. This honesty pair
                used to sit under the duplicate norms table on «Весе» (retired
                2026-08-22) — it belongs with the numbers it qualifies. */}
            <Text style={[styles.microNote, { color: theme.subtle }, theme.font.body]}>{t('micros.source')}</Text>
            <Text style={[styles.microNote, { color: theme.subtle }, theme.font.body]}>{t('micros.disclaimer')}</Text>
          </View>
        )
      ) : null}
    </Card>
  );
}

/// The day's intake for one norm row, or null when today's foods measured none
/// of it (so the caller shows no bar rather than an implied zero).
function microIntake(micros: MicroTotals, row: MicroRow): number | null {
  const src = (row.group === 'mineral' ? micros.minerals : micros.vitamins) as Record<string, number | undefined>;
  const v = src[row.key];
  return typeof v === 'number' && v > 0 ? v : null;
}

/// Whole numbers read cleanly for µg and minerals; sub-mg vitamins keep 1 dp.
function fmtIntake(row: MicroRow, v: number): string {
  return row.group === 'vitamin' && row.unit === 'mg' ? (Math.round(v * 10) / 10).toString() : Math.round(v).toString();
}

function Bar({
  value,
  max,
  color,
  track,
  height,
}: {
  value: number;
  max: number;
  color: string;
  track: string;
  height: number;
}) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  return (
    <View style={[styles.barTrack, { backgroundColor: track, height, borderRadius: height / 2 }]}>
      <View style={{ width: `${pct}%`, height, borderRadius: height / 2, backgroundColor: color }} />
    </View>
  );
}

const styles = StyleSheet.create({
  loading: { marginVertical: 24 },
  dayNav: { marginTop: 0, marginBottom: 14 },
  headerAdd: { minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  budgetDetails: { paddingBottom: 16 },
  dayHint: { fontSize: 12, lineHeight: 17, marginTop: -4, marginBottom: 10, marginHorizontal: 4 },
  // Past-day headline — mirrors the history day screen's hero.
  pastHero: { marginTop: 2, marginBottom: 16 },
  pastHeroRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  pastHeroNum: { fontSize: 49, lineHeight: 54, letterSpacing: -1.4 },
  pastHeroUnit: { fontSize: 15 },
  pastHeroSub: { fontSize: 13, lineHeight: 18, marginTop: 6, marginHorizontal: 4 },
  add: { marginTop: 0, marginBottom: 12 },
  repeatAck: { fontSize: 13, textAlign: 'center', marginBottom: 10 },
  hint: { fontSize: 13, textAlign: 'center', marginTop: 20 },
  list: { gap: 26 },
  mealTotals: { gap: 16, marginBottom: 20 },
  group: { gap: 0 },
  mealHead: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingBottom: 12,
    marginBottom: 0,
  },
  mealHeadTop: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 8,
  },
  mealName: { fontSize: 18, lineHeight: 24, letterSpacing: -0.25 },
  mealSum: { fontSize: 12 },
  mealMacros: { fontSize: 12, marginTop: 5 },
  row: { paddingVertical: 16 },
  rowMain: { flexDirection: 'row', alignItems: 'flex-start', gap: 9 },
  rowRail: { width: 7, alignSelf: 'stretch', marginTop: 6 },
  rowRule: { position: 'absolute', left: 3, width: 1, top: 7, bottom: -38 },
  rowNode: { width: 7, height: 7, borderRadius: 3.5 },
  rowBody: { flex: 1, minWidth: 0 },
  rowHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 },
  rowText: { fontSize: 16, lineHeight: 22, flex: 1, minWidth: 0 },
  rowTime: { fontSize: 11, lineHeight: 17, marginTop: 2, fontVariant: ['tabular-nums'] },
  rowHeadLarge: { flexDirection: 'column', alignItems: 'stretch' },
  rowEnergyLarge: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'flex-start', gap: 6 },
  rowEnergy: { alignItems: 'flex-end', minWidth: 43 },
  rowKcal: { fontSize: 17, lineHeight: 22, textAlign: 'right', fontVariant: ['tabular-nums'] },
  rowKcalUnit: { fontSize: 11, lineHeight: 16, marginTop: 2 },
  rowActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 6, marginTop: 8 },
  repeatBtn: { minWidth: 36, minHeight: 36, alignItems: 'center', justifyContent: 'center' },
  // The macros line carries the fold affordance: text flexes, chevron keeps its
  // intrinsic width at the right edge.
  rowMacrosLine: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  rowMacros: { fontSize: 12, marginTop: 5, lineHeight: 18, flex: 1 },
  itemsBody: { borderTopWidth: 1, marginTop: 10, paddingTop: 10 },
  itemRow: { marginBottom: 8 },
  itemName: { fontSize: 14, lineHeight: 19 },
  itemMacros: { fontSize: 12, lineHeight: 17, marginTop: 1 },
  itemsEmpty: { fontSize: 12, lineHeight: 17 },
  dayCard: { paddingTop: 0, paddingBottom: 0, marginBottom: 0 },
  dayHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
  dayTitle: { fontSize: 18, lineHeight: 24 },
  dayEyebrow: { fontSize: 18, lineHeight: 24, letterSpacing: -0.25 },
  dayChip: { fontSize: 12 },
  // The remaining/over figure stays the same fact, in the open day hierarchy.
  dayHeroRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8, marginBottom: 8 },
  dayHeroRowLarge: { flexDirection: 'column', alignItems: 'flex-start' },
  dayHeroNum: { fontSize: 49, lineHeight: 54, letterSpacing: -1.4, flexShrink: 1 },
  dayHeroLabel: { fontSize: 13, lineHeight: 18, flexShrink: 1 },
  daySecondary: { fontSize: 13, marginTop: 8 },
  dayWorkout: { fontSize: 12, marginTop: 6, lineHeight: 17 },
  dayMoveLink: { textDecorationLine: 'underline' },
  dayHowLink: { fontSize: 12, marginTop: 6, textDecorationLine: 'underline' },
  macroRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 16, marginTop: 18 },
  macroCol: { flexGrow: 1, flexBasis: '28%', minWidth: 76 },
  macroRowLarge: { flexDirection: 'column', flexWrap: 'nowrap' },
  macroColLarge: { flexBasis: 'auto', flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 },
  macroLabel: { fontSize: 12, lineHeight: 17, marginBottom: 5 },
  macroValue: { fontSize: 17, lineHeight: 23, fontVariant: ['tabular-nums'] },
  macroTarget: { fontSize: 12 },
  barTrack: { overflow: 'hidden', width: '100%' },
  microHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  // The TITLE flexes/truncates; the counter keeps its intrinsic width so
  // «измерено: N» is always whole (it used to get squeezed into a letter
  // column by the greedy title).
  microTitle: { flex: 1 },
  microSummary: { fontSize: 13 },
  microBody: { marginTop: 12 },
  microGroup: { marginTop: 10 },
  microGroupHeading: { fontSize: 12, marginBottom: 4 },
  microRow: { marginBottom: 12 },
  microRowHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 5, gap: 8 },
  microName: { fontSize: 13, flexShrink: 1 },
  microVal: { fontSize: 12, textAlign: 'right' },
  microDonor: { fontSize: 12, marginTop: 4, lineHeight: 17 },
  microDonorName: { textDecorationLine: 'underline' },
  microNote: { fontSize: 12, marginTop: 8, lineHeight: 17 },
});
