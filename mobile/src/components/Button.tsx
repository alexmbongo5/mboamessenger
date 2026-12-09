import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import Animated, { FadeIn } from 'react-native-reanimated';
import { animation, radii, spacing, typography } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

type ButtonProps = {
  label: string;
  onPress: () => void;
  variant?: 'primary' | 'outline' | 'text' | 'secondary' | 'danger';
  loading?: boolean;
  disabled?: boolean;
  haptic?: boolean;
  accessibilityLabel?: string;
};

export function Button({
  label,
  onPress,
  variant = 'primary',
  loading = false,
  disabled = false,
  haptic = true,
  accessibilityLabel,
}: ButtonProps) {
  const { colors } = useTheme();
  const isDisabled = disabled || loading;
  const backgroundColor = {
    primary: colors.primary,
    secondary: colors.accent,
    outline: 'transparent',
    text: 'transparent',
    danger: colors.danger,
  }[variant];
  const foregroundColor = {
    primary: colors.onPrimary,
    secondary: colors.onAccent,
    outline: colors.primary,
    text: colors.primary,
    danger: colors.onDanger,
  }[variant];

  const handlePress = () => {
    if (haptic) {
      void Haptics.selectionAsync().catch((error: unknown) => {
        console.warn('Retour haptique indisponible.', error);
      });
    }
    onPress();
  };

  return (
    <Animated.View entering={FadeIn.duration(animation.normal)}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? label}
        accessibilityState={{ disabled: isDisabled, busy: loading }}
        disabled={isDisabled}
        onPress={handlePress}
        style={({ pressed }) => ({
          minHeight: 48,
          paddingHorizontal: spacing.xl,
          paddingVertical: spacing.md,
          borderRadius: radii.md,
          alignItems: 'center',
          justifyContent: 'center',
          flexDirection: 'row',
          backgroundColor:
            pressed && variant === 'primary' ? colors.primaryPressed : backgroundColor,
          borderWidth: variant === 'outline' ? 1 : 0,
          borderColor: colors.primary,
          opacity: isDisabled ? 0.55 : pressed ? 0.86 : 1,
        })}
      >
        {loading ? (
          <ActivityIndicator color={foregroundColor} />
        ) : (
          <Text
            style={{
              color: foregroundColor,
              fontFamily: 'Inter_600SemiBold',
              fontSize: typography.body,
            }}
          >
            {label}
          </Text>
        )}
      </Pressable>
    </Animated.View>
  );
}
