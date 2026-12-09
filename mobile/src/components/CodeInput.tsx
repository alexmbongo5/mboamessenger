import * as Haptics from 'expo-haptics';
import { useEffect, useRef } from 'react';
import { Text, TextInput, View } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { radii, spacing, typography } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

type CodeInputProps = {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  autoFocus?: boolean;
  invalid?: boolean;
};

export function CodeInput({
  label,
  value,
  onChangeText,
  autoFocus = true,
  invalid = false,
}: CodeInputProps) {
  const { colors } = useTheme();
  const inputRef = useRef<TextInput>(null);
  const shake = useSharedValue(0);
  const shakeStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: shake.value }],
  }));

  useEffect(() => {
    if (autoFocus) {
      const timer = setTimeout(() => inputRef.current?.focus(), 250);
      return () => clearTimeout(timer);
    }
  }, [autoFocus]);

  useEffect(() => {
    if (!invalid) return;
    shake.value = withSequence(
      withTiming(-7, { duration: 35 }),
      withTiming(7, { duration: 35 }),
      withTiming(-5, { duration: 35 }),
      withTiming(5, { duration: 35 }),
      withTiming(0, { duration: 35 }),
    );
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => undefined);
  }, [invalid, shake]);

  return (
    <Animated.View
      style={[{ position: 'relative', width: '100%' }, shakeStyle]}
      accessibilityLabel={label}
    >
      <TextInput
        ref={inputRef}
        value={value}
        onChangeText={(text) => onChangeText(text.replace(/\D/g, '').slice(0, 6))}
        accessibilityLabel={label}
        accessibilityHint={label}
        keyboardType="number-pad"
        textContentType="oneTimeCode"
        autoComplete="one-time-code"
        maxLength={6}
        selectTextOnFocus
        style={{
          position: 'absolute',
          zIndex: 1,
          width: '100%',
          height: 56,
          opacity: 0,
          color: 'transparent',
        }}
      />
      <View
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ flexDirection: 'row', justifyContent: 'center', gap: spacing.sm }}
      >
        {Array.from({ length: 6 }, (_, index) => (
          <View
            key={index}
            style={{
              flex: 1,
              maxWidth: 48,
              height: 56,
              alignItems: 'center',
              justifyContent: 'center',
              borderWidth: 1,
              borderColor: invalid ? colors.danger : index === value.length ? colors.primary : colors.border,
              borderRadius: radii.md,
              backgroundColor: colors.surface,
            }}
          >
            <Text style={{ color: colors.text, fontSize: typography.title, fontFamily: 'Inter_600SemiBold' }}>
              {value[index] ?? ''}
            </Text>
          </View>
        ))}
      </View>
    </Animated.View>
  );
}
