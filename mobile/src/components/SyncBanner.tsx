import Animated, { FadeInDown, FadeOutUp } from 'react-native-reanimated';
import { Text } from 'react-native';
import { useSyncStore } from '../store/sync';
import { useTheme } from '../theme/ThemeProvider';
import { typography } from '../theme/tokens';

export function SyncBanner() {
  const { colors } = useTheme();
  const isOnline = useSyncStore((state) => state.isOnline);
  const isSyncing = useSyncStore((state) => state.isSyncing);
  if (isOnline !== false && !(isOnline === true && isSyncing)) return null;
  const offline = isOnline === false;
  return (
    <Animated.View
      entering={FadeInDown.duration(180)}
      exiting={FadeOutUp.duration(180)}
      accessibilityRole="alert"
      style={{
        minHeight: 28,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: offline ? colors.raised : colors.primarySoft,
      }}
    >
      <Text style={{
        color: offline ? colors.mutedText : colors.primary,
        fontFamily: 'Inter_500Medium',
        fontSize: typography.caption,
      }}>
        {offline ? 'Hors connexion' : 'Connexion en cours…'}
      </Text>
    </Animated.View>
  );
}
