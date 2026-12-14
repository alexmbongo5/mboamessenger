import * as Network from 'expo-network';
import { useEffect, useState } from 'react';
import { AccessibilityInfo, Platform, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useTheme } from '../theme/ThemeProvider';
import { spacing, typography } from '../theme/tokens';
import { useSessionLifecycleStore } from '../store/sessionLifecycle';

const offlineDisplayDelayMs = 1_500;

export function NetworkStatusBanner() {
  const { colors } = useTheme();
  const { t } = useTranslation('common');
  const sessionEnded = useSessionLifecycleStore((state) => state.sessionEnded);
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const update = (isConnected: boolean | null | undefined) => {
      if (!active) return;
      if (isConnected !== false) {
        if (timer) clearTimeout(timer);
        timer = undefined;
        setOffline(false);
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        if (active) setOffline(true);
      }, offlineDisplayDelayMs);
    };

    void Network.getNetworkStateAsync()
      .then((state) => update(state.isConnected))
      .catch((error: unknown) => {
        console.warn('Impossible de lire la connectivité de l’appareil.', error);
      });
    const subscription = Network.addNetworkStateListener((state) => update(state.isConnected));

    return () => {
      active = false;
      if (timer) clearTimeout(timer);
      subscription.remove();
    };
  }, []);

  useEffect(() => {
    if (offline && !sessionEnded && Platform.OS === 'ios') {
      AccessibilityInfo.announceForAccessibility(t('states.offline'));
    }
  }, [offline, sessionEnded, t]);

  if (!offline || sessionEnded) return null;
  return (
    <View
      accessibilityRole="text"
      accessibilityLiveRegion="polite"
      pointerEvents="none"
      style={{
        position: 'absolute',
        top: spacing.xs,
        left: 0,
        right: 0,
        zIndex: 1000,
        elevation: 10,
        alignItems: 'center',
      }}
    >
      <Text
        style={{
          overflow: 'hidden',
          borderRadius: 16,
          paddingHorizontal: spacing.md,
          paddingVertical: spacing.xs,
          color: colors.text,
          backgroundColor: colors.raised,
          fontFamily: 'Inter_500Medium',
          fontSize: typography.caption,
        }}
      >
        {t('states.offline')}
      </Text>
    </View>
  );
}
