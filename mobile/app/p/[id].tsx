import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { postsApi, getApiErrorMessage } from '../../src/api/client';
import { useAuthStore } from '../../src/store/auth';
import { useTheme } from '../../src/theme/ThemeProvider';
import { spacing, typography } from '../../src/theme/tokens';
import { clearPendingPostLink } from '../../src/share/pendingPostLink';

export default function PostLinkScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const accessToken = useAuthStore((state) => state.accessToken);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!id || !accessToken) return;
    let active = true;
    setLoading(true);
    void postsApi.getById(id, accessToken)
      .then(() => {
        if (!active) return;
        void clearPendingPostLink();
        router.replace({ pathname: '/(app)/(tabs)/posts' });
      })
      .catch((reason) => {
        if (active) setError(getApiErrorMessage(reason, 'Cette publication n’est pas disponible.'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [accessToken, id, router]);

  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl, backgroundColor: colors.background, paddingBottom: insets.bottom }}>
      {loading ? <ActivityIndicator color={colors.primary} /> : (
        <>
          <Text accessibilityRole="alert" style={{ color: colors.text, textAlign: 'center', fontSize: typography.body }}>{error || 'Cette publication n’est pas disponible.'}</Text>
          <Pressable accessibilityRole="button" onPress={() => router.replace('/(app)/(tabs)/posts')} style={{ minHeight: 48, justifyContent: 'center', marginTop: spacing.md }}>
            <Text style={{ color: colors.primary }}>Retour au fil</Text>
          </Pressable>
        </>
      )}
    </View>
  );
}
