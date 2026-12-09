import { Text, View } from 'react-native';
import { radii, spacing, typography } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

type BadgeProps = {
  label: string;
  tone?: 'primary' | 'accent' | 'danger' | 'neutral';
};

export function Badge({ label, tone = 'primary' }: BadgeProps) {
  const { colors } = useTheme();
  const background = {
    primary: colors.primary,
    accent: colors.accent,
    danger: colors.danger,
    neutral: colors.raised,
  }[tone];
  const foreground =
    tone === 'neutral'
      ? colors.text
      : tone === 'accent'
        ? colors.onAccent
        : tone === 'danger'
          ? colors.onDanger
          : colors.onPrimary;
  return (
    <View
      style={{
        minWidth: 22,
        minHeight: 22,
        paddingHorizontal: spacing.sm,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: radii.pill,
        backgroundColor: background,
      }}
    >
      <Text style={{ color: foreground, fontFamily: 'Inter_600SemiBold', fontSize: typography.caption }}>
        {label}
      </Text>
    </View>
  );
}
