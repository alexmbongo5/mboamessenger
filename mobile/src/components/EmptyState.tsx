import { Text, View } from 'react-native';
import { spacing, typography } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';
import { AppIcon, type AppIconName } from './AppIcon';

type EmptyStateProps = {
  title: string;
  description: string;
  icon?: AppIconName;
};

export function EmptyState({ title, description, icon = 'sparkles' }: EmptyStateProps) {
  const { colors } = useTheme();
  return (
    <View
      accessibilityRole="summary"
      style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xxl, gap: spacing.md }}
    >
      <AppIcon name={icon} size={36} color={colors.primary} />
      <Text
        style={{
          color: colors.text,
          textAlign: 'center',
          fontFamily: 'Inter_600SemiBold',
          fontSize: typography.body,
        }}
      >
        {title}
      </Text>
      <Text
        style={{
          maxWidth: 320,
          color: colors.mutedText,
          textAlign: 'center',
          fontFamily: 'Inter_400Regular',
          fontSize: typography.secondary,
          lineHeight: 20,
        }}
      >
        {description}
      </Text>
    </View>
  );
}
