import { Text, View } from 'react-native';
import { radii, spacing, typography } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';
import type { AppIconName } from './AppIcon';
import { AppIconButton } from './AppIconButton';

type HeaderProps = {
  title: string;
  subtitle?: string;
  onBack?: () => void;
  rightAction?: { label: string; onPress: () => void; icon?: AppIconName };
};

export function Header({ title, subtitle, onBack, rightAction }: HeaderProps) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        minHeight: 60,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: spacing.lg,
        gap: spacing.md,
        backgroundColor: colors.surface,
      }}
    >
      {onBack ? (
        <AppIconButton name="back" label="Retour" onPress={onBack} />
      ) : null}
      <View style={{ flex: 1 }}>
        <Text
          numberOfLines={1}
          style={{
            color: colors.text,
            fontFamily: 'Inter_600SemiBold',
            fontSize: typography.body,
          }}
        >
          {title}
        </Text>
        {subtitle ? (
          <Text
            numberOfLines={1}
            style={{
              color: colors.mutedText,
              fontFamily: 'Inter_400Regular',
              fontSize: typography.caption,
            }}
          >
            {subtitle}
          </Text>
        ) : null}
      </View>
      {rightAction ? (
        <AppIconButton
          name={rightAction.icon ?? 'chat'}
          label={rightAction.label}
          onPress={rightAction.onPress}
          containerStyle={{ borderRadius: radii.pill }}
        />
      ) : null}
    </View>
  );
}
