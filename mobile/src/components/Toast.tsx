import { Pressable, Text, View } from 'react-native';
import { radii, spacing, typography } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

type ToastProps = {
  message: string;
  visible: boolean;
  tone?: 'success' | 'error' | 'info';
  actionLabel?: string;
  onAction?: () => void;
};

export function Toast({ message, visible, tone = 'info', actionLabel, onAction }: ToastProps) {
  const { colors } = useTheme();
  if (!visible) return null;
  const background = tone === 'error' ? colors.danger : tone === 'success' ? colors.primary : colors.text;
  const foreground =
    tone === 'error' ? colors.onDanger : tone === 'success' ? colors.onPrimary : colors.background;
  return (
    <View
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      style={{
        position: 'absolute',
        left: spacing.lg,
        right: spacing.lg,
        bottom: spacing.xl,
        padding: spacing.lg,
        borderRadius: radii.md,
        backgroundColor: background,
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
        <Text style={{ flex: 1, color: foreground, fontFamily: 'Inter_500Medium', fontSize: typography.secondary }}>
          {message}
        </Text>
        {actionLabel && onAction ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={actionLabel}
            onPress={onAction}
            style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
          >
            <Text style={{ color: foreground, fontFamily: 'Inter_700Bold', fontSize: typography.secondary }}>
              {actionLabel}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
