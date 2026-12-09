import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Linking,
  Platform,
  Pressable,
  Text,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { Trans, useTranslation } from 'react-i18next';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LEGAL_URLS, TERMS_VERSION } from '../src/config/legal';
import { readLegalAcceptance, saveLegalAcceptance } from '../src/legal/termsAcceptance';
import { useAuthStore } from '../src/store/auth';
import { useTheme } from '../src/theme/ThemeProvider';
import { radii, spacing, typography } from '../src/theme/tokens';

export default function WelcomeScreen() {
  const { t } = useTranslation('welcome');
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const hydrated = useAuthStore((state) => state.hydrated);
  const accessToken = useAuthStore((state) => state.accessToken);
  const bounce = useSharedValue(0);
  const bounceStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: bounce.value }],
  }));
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  useEffect(() => {
    if (Platform.OS === 'web') return undefined;
    bounce.value = withRepeat(
      withSequence(
        withTiming(-7, { duration: 850 }),
        withTiming(0, { duration: 850 }),
      ),
      -1,
      false,
    );
    return () => cancelAnimation(bounce);
  }, [bounce]);

  useEffect(() => {
    if (!hydrated) return undefined;
    let active = true;
    void readLegalAcceptance()
      .then((acceptance) => {
        if (active && acceptance?.termsVersion === TERMS_VERSION) {
          router.replace(accessToken ? '/(app)/(tabs)' : '/(auth)/login');
        }
      })
      .catch((error: unknown) => {
        console.error('Impossible de vérifier l’acceptation des conditions.', error);
        if (active) setErrorMessage(t('readError'));
      });
    return () => {
      active = false;
    };
  }, [accessToken, hydrated, router, t]);

  const openLegalPage = (url: string) => {
    setErrorMessage('');
    void Linking.openURL(url).catch((error: unknown) => {
      console.error('Impossible d’ouvrir une page légale.', error);
      setErrorMessage(t('linkError'));
    });
  };

  const acceptAndContinue = async () => {
    setSubmitting(true);
    setErrorMessage('');
    try {
      await saveLegalAcceptance();
      router.replace(accessToken ? '/(app)/(tabs)' : '/(auth)/login');
    } catch (error) {
      console.error('Impossible d’enregistrer l’acceptation des conditions.', error);
      setErrorMessage(t('saveError'));
      setSubmitting(false);
    }
  };

  const brandLogo = (
    <Image
      accessible={false}
      source={require('../logo.jpeg')}
      resizeMode="contain"
      style={{ width: 156, height: 156, borderRadius: radii.pill }}
    />
  );

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <View
        style={{
          flex: 1,
          justifyContent: 'space-between',
          paddingHorizontal: spacing.xl,
          paddingTop: spacing.xl,
          paddingBottom: Math.max(insets.bottom, spacing.lg),
        }}
      >
        <View
          style={{
            flex: 1,
            alignItems: 'center',
            justifyContent: 'center',
            gap: spacing.lg,
            paddingVertical: spacing.xl,
          }}
        >
          {Platform.OS === 'web' ? (
            <View
              accessible
              accessibilityRole="image"
              accessibilityLabel={t('appLogo')}
              style={{
                width: 156,
                height: 156,
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: radii.pill,
                backgroundColor: '#000000',
              }}
            >
              {brandLogo}
            </View>
          ) : (
            <Animated.View
              accessible
              accessibilityRole="image"
              accessibilityLabel={t('appLogo')}
              style={[
                {
                  width: 156,
                  height: 156,
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderRadius: radii.pill,
                  backgroundColor: '#000000',
                },
                bounceStyle,
              ]}
            >
              {brandLogo}
            </Animated.View>
          )}
          <Text
            accessibilityRole="header"
            style={{
              color: colors.text,
              fontSize: typography.title + 4,
              fontWeight: '700',
              textAlign: 'center',
            }}
          >
            {t('title')}
          </Text>
          <Text
            style={{
              color: colors.secondaryText,
              fontSize: typography.body,
              lineHeight: 24,
              textAlign: 'center',
              maxWidth: 340,
            }}
          >
            {t('tagline')}
          </Text>
        </View>

        <View style={{ gap: spacing.lg }}>
          <Text
            style={{
              color: colors.secondaryText,
              fontSize: typography.secondary,
              lineHeight: 21,
              textAlign: 'center',
            }}
          >
            <Trans
              ns="welcome"
              i18nKey="consent"
              components={{
                terms: (
                  <Text
                    accessibilityRole="link"
                    onPress={() => openLegalPage(LEGAL_URLS.terms)}
                    style={{ color: colors.primary, fontWeight: '700', textDecorationLine: 'underline' }}
                  />
                ),
                privacy: (
                  <Text
                    accessibilityRole="link"
                    onPress={() => openLegalPage(LEGAL_URLS.privacy)}
                    style={{ color: colors.primary, fontWeight: '700', textDecorationLine: 'underline' }}
                  />
                ),
              }}
            />
          </Text>

          {errorMessage ? (
            <Text
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
              style={{ color: colors.danger, fontSize: typography.secondary, textAlign: 'center' }}
            >
              {errorMessage}
            </Text>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('continue')}
            accessibilityState={{ busy: submitting, disabled: submitting }}
            disabled={submitting}
            onPress={() => void acceptAndContinue()}
            style={({ pressed }) => ({
              minHeight: 56,
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: radii.md,
              backgroundColor: pressed ? colors.primaryPressed : colors.primary,
              opacity: submitting ? 0.75 : 1,
              paddingHorizontal: spacing.lg,
              paddingVertical: spacing.md,
            })}
          >
            {submitting ? (
              <ActivityIndicator color={colors.onPrimary} />
            ) : (
              <Text style={{ color: colors.onPrimary, fontSize: typography.body, fontWeight: '700' }}>
                {t('continue')}
              </Text>
            )}
          </Pressable>
        </View>
      </View>
    </View>
  );
}
