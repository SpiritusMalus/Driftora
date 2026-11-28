import { formatDecimal, formatInt } from '@/lib/core/format';
import { Ionicons } from '@expo/vector-icons';
import { Stack, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { ListGroup, type RowSpec } from '@/components/ui/ListGroup';
import { Screen } from '@/components/ui/Screen';
import { SectionHeader } from '@/components/ui/SectionHeader';
import { useDatabase } from '@/lib/core/db/DatabaseProvider';
import { listEntriesForDay } from '@/lib/core/db/food';
import { listMoodsForDay } from '@/lib/core/db/mood';
import type { FoodEntry, MoodRow, WorkoutRow } from '@/lib/core/db/schema';
import { ensureSettings } from '@/lib/core/db/settings';
import {
  dayBudgetKcal,
  restingPlan,
  stepsEarnedKcal,
  stepsOutsideWorkouts,
} from '@/lib/core/insights/bodyMetrics';
import { getStepsRow } from '@/lib/core/db/steps';
import { getWeightForDay } from '@/lib/core/db/weight';
import { creditedWorkoutKcal, listWorkoutsForDay } from '@/lib/core/db/workouts';
import { shortMealTitle } from '@/lib/core/insights/mealTitle';
import { formatDayTitle, parseDayKey } from '@/lib/i18n/formatDay';
import { foodDiaryHref, loggedFoodHref, parseDiaryDay } from '@/lib/navigation/food';
import { formatWorkoutLine, formatWorkoutValue } from '@/lib/i18n/formatWorkout';
import { useTheme } from '@/lib/theme/theme';
import { typeScale } from '@/lib/theme/typography';

/// One past day: the food log (each entry is TAPPABLE — it opens the normal
/// /food/[id] edit screen where the meal can be changed or deleted, so «закинул
/// спеша вчера» is fixable), the workouts, the mood check-ins, and the body
/// facts (weight, steps) when they exist. Reached from the day-history list
/// behind the «Сегодня ⌄» title. A chevron + a one-line hint make the edit
/// affordance obvious — without them the kcal value sits where the chevron
/// would, and the row reads as a dead label (tester: «нельзя что-то поменять»).
///
/// Workouts sit right under the food: those two are what MOVED the day's eating
/// budget, and a yesterday's session used to be invisible here even though the
/// budget it shifted was not.
export default function HistoryDayScreen() {
  const { t } = useTranslation();
  const theme = useTheme();
  const router = useRouter();
  const db = useDatabase();
  const { date } = useLocalSearchParams<{ date?: string }>();
  const day = parseDiaryDay(date);
  const dayDate = useMemo(() => day ? parseDayKey(day) : null, [day]);

  const [entries, setEntries] = useState<FoodEntry[]>([]);
  const [moods, setMoods] = useState<MoodRow[]>([]);
  const [workoutRows, setWorkoutRows] = useState<WorkoutRow[]>([]);
  const [weightKg, setWeightKg] = useState<number | null>(null);
  const [steps, setSteps] = useState<number | null>(null);
  const [hideCalories, setHideCalories] = useState(false);
  /// Норма ЭТОГО дня, собранная той же формулой, что и живой бюджет на «Еде»:
  /// resting-база + заработанное движением. null — когда цели нет, приложение
  /// на паузе или профиля не хватает: выдумывать норму нельзя.
  const [dayTarget, setDayTarget] = useState<number | null>(null);
  const [loaded, setLoaded] = useState(false);

  useFocusEffect(
    useCallback(() => {
      let active = true;
      void (async () => {
        if (!db) return;
        // A malformed day key must land on the honest empty state, not an
        // eternally blank body (loaded would otherwise never flip).
        if (!dayDate || !day) {
          setLoaded(true);
          return;
        }
        const [settings, dayEntries, dayMoods, dayWorkouts, weightRow, stepsRow] = await Promise.all([
          ensureSettings(db),
          listEntriesForDay(db, dayDate),
          listMoodsForDay(db, dayDate),
          // By the day KEY, not the Date: that's the column workouts are stored
          // and grouped by everywhere else (a device import keys on its start).
          listWorkoutsForDay(db, day),
          getWeightForDay(db, day),
          getStepsRow(db, day),
        ]);
        if (!active) return;
        setHideCalories(settings.hideCalories);
        setEntries(dayEntries);
        setMoods(dayMoods);
        setWorkoutRows(dayWorkouts);
        setWeightKg(weightRow ? weightRow.weightKg : null);
        setSteps(stepsRow != null ? Number(stepsRow.steps) : null);
        // «Сколько я недоел или переел» — единственный вопрос, на который день
        // не отвечал: съеденное показывалось без нормы, с которой его сравнить.
        // Норму собираем ровно как «Еда»: resting-база плюс заработанное шагами
        // и тренировками — иначе два экрана называли бы один день по-разному.
        const goalActive = settings.targetsSetAt != null && !settings.paused;
        const kg = weightRow?.weightKg ?? 0;
        const base = goalActive
          ? restingPlan(
              {
                sex: settings.sex,
                birthYear: settings.birthYear,
                heightCm: settings.heightCm,
                activityLevel: settings.activityLevel,
                bodyFatPct: settings.bodyFatPct,
                waistCm: settings.waistCm,
                bmrFactor: settings.bmrFactor,
              },
              kg,
              settings.goalMode,
              dayDate,
              settings.goalWeightKg,
              settings.deficitTempo,
            )
          : null;
        if (base != null && kg > 0) {
          const raw = stepsRow != null ? Number(stepsRow.steps) : 0;
          const inWorkouts = stepsRow != null ? Number(stepsRow.workoutSteps ?? 0) : 0;
          const stepsAdd = stepsEarnedKcal(stepsOutsideWorkouts(raw, inWorkouts), kg);
          const workoutKcal = dayWorkouts.reduce((sum, workout) => sum + creditedWorkoutKcal(workout), 0);
          const workoutAdd = Math.round(Math.max(0, workoutKcal));
          setDayTarget(dayBudgetKcal(base.baseKcal, base.minDayKcal, stepsAdd + workoutAdd));
        } else {
          setDayTarget(null);
        }
        setLoaded(true);
      })();
      return () => {
        active = false;
      };
    }, [db, day, dayDate]),
  );

  const totals = entries.reduce(
    (acc, e) => ({
      kcal: acc.kcal + e.kcal,
      prot: acc.prot + e.proteinG,
      fat: acc.fat + e.fatG,
      carb: acc.carb + e.carbG,
    }),
    { kcal: 0, prot: 0, fat: 0, carb: 0 },
  );

  const foodRows: RowSpec[] = entries.map((e) => ({
    key: String(e.id),
    title: e.parseStatus != null
      ? t(e.parseStatus === 'pending' ? 'food.bg.parsing' : 'food.bg.failed')
      : e.rawText.trim().length > 0 ? shortMealTitle(e.rawText) : t('food.untitled'),
    subtitle: e.meal ? t(`food.meal.${e.meal}`) : formatTime(new Date(e.ts)),
    // Keep the kcal (or protein) value, but pair it with a chevron so the row
    // visibly invites a tap — ListGroup hides its own chevron once `right` is set.
    right: (
      <View style={styles.rowRight}>
        <Text style={[styles.rowValue, { color: theme.text }, theme.font.bodyMedium]}>
          {hideCalories
            ? `${t('macros.protein')} ${Math.round(e.proteinG)}`
            : `${Math.round(e.kcal)} ${t('units.kcal')}`}
        </Text>
        <Ionicons name="chevron-forward" size={theme.isIOS ? 16 : 18} color={theme.tertiary} />
      </View>
    ),
    onPress: () => router.push(loggedFoodHref(e)),
  }));

  // The session as it was logged, with its burn on the right — or, under
  // «Скрыть калории», the line alone: the workout stays visible, only the
  // number goes (`formatWorkoutValue` owns that rule).
  const workoutListRows: RowSpec[] = workoutRows.map((w) => {
    const value = formatWorkoutValue(w, t, hideCalories);
    return {
      key: String(w.id),
      title: formatWorkoutLine(w, t),
      subtitle: formatTime(new Date(w.ts)),
      // Tappable, exactly like the food rows above: a past session was a dead
      // label here, so a wrong yesterday's workout could only be fixed by
      // deleting it from the workout screen's own day view.
      right: (
        <View style={styles.rowRight}>
          {value == null ? null : (
            <Text style={[styles.rowValue, { color: theme.text }, theme.font.bodyMedium]}>{value}</Text>
          )}
          <Ionicons name="chevron-forward" size={theme.isIOS ? 16 : 18} color={theme.tertiary} />
        </View>
      ),
      onPress: () => router.push(`/workout/${w.id}`),
    };
  });

  const moodRows: RowSpec[] = moods.map((m) => ({
    key: String(m.id),
    title: formatTime(m.ts),
    right: (
      <Text style={[styles.rowValue, { color: theme.text }, theme.font.bodyBold]}>
        {m.value}/10
      </Text>
    ),
  }));

  // Body facts fold into one quiet line («Вес 72.3 кг · Шаги 8 420») instead of
  // a two-row card — they're context, not the day's headline.
  const bodyParts: string[] = [];
  if (weightKg != null)
    bodyParts.push(`${t('history.weightRow')} ${formatDecimal(weightKg, 1)} ${t('weight.unit')}`);
  if (steps != null) bodyParts.push(`${t('history.stepsRow')} ${formatSteps(steps)}`);
  const bodyLine = bodyParts.length > 0 ? bodyParts.join(' · ') : null;

  // Недобор/перебор за день. Округляем ОБА числа перед вычитанием, чтобы
  // подпись сходилась с показанным съеденным: иначе 1849.6 против 2100 даёт
  // «недобор 250» рядом с числом «1850».
  const hasFood = entries.length > 0;
  const eatenRounded = Math.round(totals.kcal);
  const balanceLine =
    hideCalories || dayTarget == null
      ? null
      : (() => {
          const target = Math.round(dayTarget);
          if (!hasFood) return `${t('home.food.dayGoal')} ${formatInt(target)} ${t('units.kcal')}`;
          const diff = eatenRounded - target;
          if (diff === 0) return t('history.balanceExact', { target });
          return diff < 0
            ? t('history.balanceUnder', { target, diff: -diff })
            : t('history.balanceOver', { target, diff });
        })();

  const emptyDay =
    loaded &&
    entries.length === 0 &&
    moods.length === 0 &&
    workoutRows.length === 0 &&
    bodyLine == null;

  return (
    <Screen>
      <Stack.Screen
        options={{ title: day ? formatDayTitle(day, t) : t('history.title') }}
      />
      {db == null ? (
        <Text style={[styles.hint, { color: theme.subtle }, theme.font.body]}>
          {t('history.dbUnavailable')}
        </Text>
      ) : (
        <>
          {!hasFood && balanceLine != null ? (
            <Text style={[styles.bodyLine, { color: theme.text }, theme.font.bodySemiBold]}>
              {balanceLine}
            </Text>
          ) : null}
          {emptyDay ? (
            <Text style={[styles.hint, { color: theme.subtle }, theme.font.body]}>
              {t('history.emptyDay')}
            </Text>
          ) : null}
          {hasFood ? (
            <View style={[styles.hero, { borderColor: theme.separator }]}>
              <View style={styles.heroRow}>
                <Text style={[styles.heroNum, { color: theme.heroAccent }, theme.font.heading]}>
                  {hideCalories ? Math.round(totals.prot) : Math.round(totals.kcal)}
                </Text>
                <Text style={[styles.heroUnit, { color: theme.subtle }, theme.font.body]}>
                  {hideCalories ? t('units.g') : t('units.kcal')}
                </Text>
              </View>
              <Text style={[styles.heroSub, { color: theme.subtle }, theme.font.body]}>
                {hideCalories
                  ? t('macros.protein')
                  : t('history.macrosLine', {
                      prot: Math.round(totals.prot),
                      fat: Math.round(totals.fat),
                      carb: Math.round(totals.carb),
                    })}
              </Text>
              {/* Норма этого дня и расхождение с ней. Прячется под «скрыть
                  калории» — там весь экран живёт без цифр ккал — и когда нормы
                  нет: сравнивать не с чем, а выдуманная норма хуже её отсутствия. */}
              {balanceLine != null ? (
                <Text style={[styles.heroSub, { color: theme.subtle }, theme.font.body]}>
                  {balanceLine}
                </Text>
              ) : null}
            </View>
          ) : null}
          {day ? (
            <View style={styles.foodHeading}>
              {hasFood ? <SectionHeader>{t('history.foodSection')}</SectionHeader> : null}
              <Pressable accessibilityRole="link" onPress={() => router.push(foodDiaryHref(day))}
                style={({ pressed }) => [styles.diaryLink, { opacity: pressed ? 0.65 : 1 }]}>
                <Text style={[theme.font.bodySemiBold, { color: theme.primary }]}>{t('food.openDiary')}</Text>
                <Ionicons name="chevron-forward" size={16} color={theme.primary} />
              </Pressable>
            </View>
          ) : null}
          {hasFood ? (
            <>
              <Text style={[styles.editHint, { color: theme.subtle }, theme.font.body]}>
                {t('history.foodEditHint')}
              </Text>
              <ListGroup rows={foodRows} />
            </>
          ) : null}
          {workoutListRows.length > 0 ? (
            <View style={styles.section}>
              <SectionHeader>{t('history.workoutSection')}</SectionHeader>
              <Text style={[styles.editHint, { color: theme.subtle }, theme.font.body]}>
                {t('history.workoutEditHint')}
              </Text>
              <ListGroup rows={workoutListRows} />
            </View>
          ) : null}
          {moodRows.length > 0 ? (
            <View style={styles.section}>
              <SectionHeader>{t('history.moodSection')}</SectionHeader>
              <ListGroup rows={moodRows} />
            </View>
          ) : null}
          {bodyLine != null ? (
            <View style={styles.section}>
              <SectionHeader>{t('history.otherSection')}</SectionHeader>
              <Text style={[styles.bodyLine, { color: theme.text }, theme.font.bodyMedium]}>
                {bodyLine}
              </Text>
            </View>
          ) : null}
        </>
      )}
    </Screen>
  );
}

/// Local hh:mm.
function formatTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/// Thin-space thousands so "6 240" reads like the steps widget.
function formatSteps(n: number): string {
  return formatInt(n);
}

const styles = StyleSheet.create({
  foodHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' },
  diaryLink: { flexDirection: 'row', alignItems: 'center', gap: 5, minHeight: 48 },
  hint: { fontSize: 13, textAlign: 'center', marginTop: 20 },
  // Day headline: kcal (or protein) big in coral, macros riding quietly under —
  // mirrors the «Вес»/«Шаги» heroes from the redesign wave.
  hero: { marginTop: 8, marginBottom: 0, paddingBottom: 20, borderBottomWidth: StyleSheet.hairlineWidth },
  heroRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'baseline', gap: 8 },
  heroNum: { ...typeScale.calorie },
  heroUnit: { fontSize: 15 },
  heroSub: { fontSize: 13, lineHeight: 18, marginTop: 8 },
  section: { marginTop: 0 },
  // Quiet one-liner under «Еда» so the tap-to-edit affordance is stated, not
  // just implied by the chevron.
  editHint: { fontSize: 12, lineHeight: 17, marginBottom: 8 },
  rowRight: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  rowValue: { fontSize: 16, fontVariant: ['tabular-nums'] },
  bodyLine: { fontSize: 16, lineHeight: 22 },
});
