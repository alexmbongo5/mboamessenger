import { Pressable, Text, View } from 'react-native';
import { Avatar } from './Avatar';
import { Badge } from './Badge';
import { radii, spacing, typography } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

type ListItemProps = {
  name: string;
  initials: string;
  message: string;
  time: string;
  unread?: number;
  online?: boolean;
  onPress: () => void;
};

export function ListItem({ name, initials, message, time, unread = 0, online, onPress }: ListItemProps) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${name}, ${message}${unread ? `, ${unread} messages non lus` : ''}`}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 76,
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.md,
        paddingHorizontal: spacing.lg,
        paddingVertical: spacing.sm,
        backgroundColor: pressed ? colors.raised : colors.surface,
        borderRadius: radii.md,
      })}
    >
      <Avatar name={name} initials={initials} online={online} />
      <View style={{ flex: 1, minWidth: 0, gap: spacing.xs }}>
        <Text
          numberOfLines={1}
          style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}
        >
          {name}
        </Text>
        <Text
          numberOfLines={1}
          style={{ color: colors.mutedText, fontFamily: 'Inter_400Regular', fontSize: typography.secondary }}
        >
          {message}
        </Text>
      </View>
      <View style={{ alignItems: 'flex-end', gap: spacing.xs }}>
        <Text style={{ color: colors.mutedText, fontFamily: 'Inter_400Regular', fontSize: typography.caption }}>
          {time}
        </Text>
        {unread ? <Badge label={String(unread)} tone="primary" /> : null}
      </View>
    </Pressable>
  );
}
