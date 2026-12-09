import { Redirect, useLocalSearchParams, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import Animated, { FadeIn, ZoomIn } from 'react-native-reanimated';
import { authApi, ApiClientError, getApiErrorMessage } from '../../src/api/client';
import { AdinkraPattern } from '../../src/components/AdinkraPattern';
import { AppIcon } from '../../src/components/AppIcon';
import { Button } from '../../src/components/Button';
import { CodeInput } from '../../src/components/CodeInput';
import { useNetworkAvailability } from '../../src/hooks/useNetworkAvailability';
import { useAuthStore } from '../../src/store/auth';
import { useTheme } from '../../src/theme/ThemeProvider';
import { animation, radii, spacing, typography } from '../../src/theme/tokens';
import { useTranslation } from 'react-i18next';

export default function VerifyEmailScreen() {
  const { t } = useTranslation('auth');
  const { colors } = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<{ email?: string }>();
  const accessToken = useAuthStore((state) => state.accessToken);
  const user = useAuthStore((state) => state.user);
  const updateUser = useAuthStore((state) => state.updateUser);
  const isOnline = useNetworkAvailability();
  const [code, setCode] = useState('');
  const [remainingSeconds, setRemainingSeconds] = useState(60);
  const [errorMessage, setErrorMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const emailMasked = params.email || user?.emailMasked || '';

  useEffect(() => {
    if (remainingSeconds <= 0) return undefined;
    const timer = setInterval(() => setRemainingSeconds((value) => Math.max(0, value - 1)), 1000);
    return () => clearInterval(timer);
  }, [remainingSeconds]);

  if (!accessToken) return <Redirect href="/(auth)/login" />;
  if (user?.emailVerified) return <Redirect href="/(app)/(tabs)" />;

  const finish = () => router.replace('/(app)/(tabs)');

  const submitCode = async () => {
    if (!isOnline || code.length !== 6 || submitting) return;
    setSubmitting(true);
    setErrorMessage('');
    try {
      await authApi.verifyEmail(code, accessToken);
      if (user) updateUser({ ...user, emailVerified: true });
      setSuccess(true);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
      setTimeout(finish, 850);
    } catch (error) {
      if (error instanceof ApiClientError && error.code === 'INVALID_OR_EXPIRED_CODE') {
        setErrorMessage(t('verification.invalidCode'));
      } else {
        setErrorMessage(getApiErrorMessage(error, t('verification.failed')));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const resendCode = async () => {
    if (!isOnline || remainingSeconds > 0 || submitting) return;
    setErrorMessage('');
    setSubmitting(true);
    try {
      await authApi.resendVerification(accessToken);
      setCode('');
      setRemainingSeconds(60);
    } catch (error) {
      setErrorMessage(getApiErrorMessage(error, t('verification.resendFailed')));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <AdinkraPattern opacity={0.035} />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <ScrollView
          contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: spacing.lg }}
          keyboardShouldPersistTaps="handled"
        >
          <Animated.View
            entering={FadeIn.duration(animation.normal)}
            style={{
              width: '100%',
              maxWidth: 420,
              alignSelf: 'center',
              padding: spacing.xl,
              borderRadius: radii.xl,
              backgroundColor: colors.surface,
              gap: spacing.lg,
            }}
          >
            <Text accessibilityRole="header" style={{ color: colors.text, fontSize: typography.title, fontFamily: 'Inter_700Bold', textAlign: 'center' }}>
              {t('verification.title')}
            </Text>
            <Text style={{ color: colors.mutedText, fontSize: typography.secondary, textAlign: 'center', lineHeight: 22 }}>
              {t('verification.description', { email: emailMasked })}
            </Text>
            {success ? (
              <Animated.View entering={ZoomIn.duration(animation.normal)} style={{ alignItems: 'center', padding: spacing.md }}>
                <AppIcon name="checkCircle" size={58} color={colors.primary} />
                <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
                  {t('verification.success')}
                </Text>
              </Animated.View>
            ) : (
              <>
                <CodeInput
                  label={t('verification.code')}
                  value={code}
                  onChangeText={(value) => { setCode(value); setErrorMessage(''); }}
                  invalid={Boolean(errorMessage)}
                />
                {errorMessage ? (
                  <Text accessibilityRole="alert" style={{ color: colors.danger, textAlign: 'center', fontSize: typography.secondary }}>
                    {errorMessage}
                  </Text>
                ) : null}
                <Button
                  label={t('verification.confirm')}
                  onPress={() => void submitCode()}
                  loading={submitting}
                  disabled={!isOnline || code.length !== 6 || submitting}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: !isOnline || remainingSeconds > 0 || submitting }}
                  disabled={!isOnline || remainingSeconds > 0 || submitting}
                  onPress={() => void resendCode()}
                  style={{ minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                >
                  <Text style={{ color: remainingSeconds > 0 ? colors.mutedText : colors.primary, fontSize: typography.secondary, fontFamily: 'Inter_600SemiBold' }}>
                    {remainingSeconds > 0
                      ? t('verification.resendIn', { seconds: remainingSeconds })
                      : t('verification.resend')}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={finish}
                  style={{ minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                >
                  <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>{t('verification.later')}</Text>
                </Pressable>
              </>
            )}
          </Animated.View>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}
