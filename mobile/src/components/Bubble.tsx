import { Text, View } from 'react-native';
import { radii, spacing, typography } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

type BubbleProps = {
  text: string;
  time: string;
  sent?: boolean;
};

export function Bubble({ text, time, sent = false }: BubbleProps) {
  const { colors } = useTheme();
  return (
    <View
      style={{
        alignSelf: sent ? 'flex-end' : 'flex-start',
        maxWidth: '82%',
        paddingHorizontal: spacing.lg,
        paddingVertical: spacing.md,
        borderRadius: radii.lg,
        borderBottomRightRadius: sent ? radii.sm : radii.lg,
        borderBottomLeftRadius: sent ? radii.lg : radii.sm,
        backgroundColor: sent ? colors.sentBubble : colors.receivedBubble,
      }}
    >
      <Text style={{ color: colors.text, fontFamily: 'Inter_400Regular', fontSize: typography.body }}>
        {text}
      </Text>
      <Text
        style={{
          alignSelf: 'flex-end',
          marginTop: spacing.xs,
          color: colors.mutedText,
          fontFamily: 'Inter_400Regular',
          fontSize: typography.caption,
        }}
      >
        {time}
      </Text>
    </View>
  );
}
