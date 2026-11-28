import { useRef } from 'react';
import type { ScrollView, TextInput } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { scrollFocusedInputAboveKeyboard } from '@/components/ui/Screen';

export function useMealWeightFields() {
  const scrollRef = useRef<ScrollView>(null);
  const weightInputs = useRef<(TextInput | null)[]>([]);
  const { top } = useSafeAreaInsets();

  function weightFieldProps(index: number, count: number) {
    return {
      weightInputRef: (input: TextInput | null) => {
        weightInputs.current[index] = input;
      },
      onNextWeight: index + 1 < count ? () => {
        const next = weightInputs.current[index + 1];
        if (!next) return;
        next.focus();
        // The keyboard is already open, so changing focus may not emit another
        // keyboard event. Reveal the new field after native focus moves.
        requestAnimationFrame(() => scrollFocusedInputAboveKeyboard(scrollRef, top, next));
      } : undefined,
    };
  }

  return { scrollRef, weightFieldProps };
}
