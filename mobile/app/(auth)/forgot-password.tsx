import { Link, Redirect, useRouter } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { FadeIn, ZoomIn } from 'react-native-reanimated';
import { z } from 'zod';
import { authApi, ApiClientError, getApiErrorMessage } from '../../src/api/client';
import { AdinkraPattern } from '../../src/components/AdinkraPattern';
import { AppIcon } from '../../src/components/AppIcon';
import { Button } from '../../src/components/Button';
import { CodeInput } from '../../src/components/CodeInput';
import { Input } from '../../src/components/Input';
import { useNetworkAvailability } from '../../src/hooks/useNetworkAvailability';
import { passwordStrength } from '../../src/lib/password-strength';
import { useAuthStore } from '../../src/store/auth';
import { useTheme } from '../../src/theme/ThemeProvider';
import { animation, radii, spacing, typography } from '../../src/theme/tokens';
import { useTranslation } from 'react-i18next';

type RecoveryStep = 'email' | 'code' | 'password' | 'success';
const emailSchema = z.string().trim().toLowerCase().max(254).email();
const usernamePattern = /^[a-z0-9._]{3,24}$/;

export default function ForgotPasswordScreen() {
  const { t } = useTranslation('auth');
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const accessToken = useAuthStore((state) => state.accessToken);
  const isOnline = useNetworkAvailability();
  const [step, setStep] = useState<RecoveryStep>('email');
  const [identifier, setIdentifier] = useState('');
  const [code, setCode] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [confirmationVisible, setConfirmationVisible] = useState(false);
  const [codeExpiresAt, setCodeExpiresAt] = useState(0);
  const [resendAt, setResendAt] = useState(0);
  const [clockNow, setClockNow] = useState(Date.now());
  const [errorMessage, setErrorMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const normalizedIdentifier = identifier.trim().toLowerCase();
  const identifierIsValid = emailSchema.safeParse(identifier).success
    || usernamePattern.test(normalizedIdentifier);
  const resendSeconds = Math.max(0, Math.ceil((resendAt - clockNow) / 1000));
  const codeSeconds = Math.max(0, Math.ceil((codeExpiresAt - clockNow) / 1000));
  const strength = useMemo(() => passwordStrength(newPassword), [newPassword]);
  const confirmationMatches = Boolean(confirmation) && confirmation === newPassword;

  useEffect(() => {
    if (codeExpiresAt === 0 && resendAt === 0) return undefined;
    const timer = setInterval(() => {
      const now = Date.now();
      setClockNow(now);
      if (now >= codeExpiresAt && now >= resendAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [codeExpiresAt, resendAt]);

  useEffect(() => {
    if (step !== 'success') return undefined;
    const timer = setTimeout(() => router.replace('/(auth)/login'), 900);
    return () => clearTimeout(timer);
  }, [router, step]);

  if (accessToken) return <Redirect href="/(app)/(tabs)" />;

  const errorFor = (error: unknown, fallback: string): string => {
    if (error instanceof ApiClientError) {
      if (['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'REQUEST_ABORTED', 'OFFLINE'].includes(error.code)) {
        return t('forgot.offline');
      }
      if (error.code === 'RESET_RATE_LIMITED') return t('forgot.tooManyRequests');
      if (error.code === 'RESET_CODE_INVALID') return t('forgot.invalidCode');
      if (error.code === 'RESET_CODE_EXPIRED') return t('forgot.codeExpired');
      if (error.code === 'RESET_CODE_TOO_MANY_ATTEMPTS') return t('forgot.tooManyAttempts');
      if (error.code === 'RESET_TOKEN_EXPIRED' || error.code === 'RESET_TOKEN_INVALID') {
        return t('forgot.resetTokenExpired');
      }
    }
    return getApiErrorMessage(error, fallback);
  };

  const startCodeTimers = () => {
    const now = Date.now();
    setClockNow(now);
    setCodeExpiresAt(now + 10 * 60 * 1000);
    setResendAt(now + 60 * 1000);
  };

  const requestCode = async () => {
    if (!isOnline) {
      setErrorMessage(t('forgot.offline'));
      return;
    }
    if (!identifierIsValid || submitting) return;
    setSubmitting(true);
    setErrorMessage('');
    try {
      await authApi.forgotPassword(normalizedIdentifier);
      setCode('');
      setResetToken('');
      startCodeTimers();
      setStep('code');
    } catch (error) {
      setErrorMessage(errorFor(error, t('forgot.sendFailed')));
    } finally {
      setSubmitting(false);
    }
  };

  const resendCode = async () => {
    if (!isOnline || resendSeconds > 0 || submitting) return;
    setSubmitting(true);
    setErrorMessage('');
    try {
      await authApi.forgotPassword(normalizedIdentifier);
      setCode('');
      setResetToken('');
      startCodeTimers();
    } catch (error) {
      setErrorMessage(errorFor(error, t('forgot.sendFailed')));
    } finally {
      setSubmitting(false);
    }
  };

  const verifyCode = async () => {
    if (!isOnline || code.length !== 6 || codeSeconds === 0 || submitting) return;
    setSubmitting(true);
    setErrorMessage('');
    try {
      const result = await authApi.verifyResetCode(normalizedIdentifier, code);
      const now = Date.now();
      setClockNow(now);
      setCodeExpiresAt(now + 10 * 60 * 1000);
      setResetToken(result.resetToken);
      setStep('password');
    } catch (error) {
      setErrorMessage(errorFor(error, t('forgot.codeFailed')));
    } finally {
      setSubmitting(false);
    }
  };

  const resetPassword = async () => {
    if (!isOnline || submitting || !resetToken || codeSeconds === 0
      || newPassword.length < 8 || !confirmationMatches) return;
    setSubmitting(true);
    setErrorMessage('');
    try {
      await authApi.resetPassword(resetToken, newPassword);
      setStep('success');
    } catch (error) {
      setErrorMessage(errorFor(error, t('forgot.resetFailed')));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.background, paddingTop: insets.top, paddingBottom: insets.bottom }}>
      <AdinkraPattern opacity={0.035} />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <ScrollView
          contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: spacing.lg, paddingBottom: spacing.xl }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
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
              {step === 'email' ? t('forgot.title') : null}
              {step === 'code' ? t('forgot.codeTitle') : null}
              {step === 'password' ? t('forgot.passwordTitle') : null}
            </Text>
            {!isOnline ? (
              <Text accessibilityRole="alert" style={{ color: colors.danger, textAlign: 'center' }}>
                {t('forgot.offline')}
              </Text>
            ) : null}
            {step === 'email' ? (
              <>
                <Text style={{ color: colors.mutedText, fontSize: typography.secondary, textAlign: 'center', lineHeight: 22 }}>
                  {t('forgot.description')}
                </Text>
                <Text style={{ color: colors.mutedText, fontSize: typography.caption, textAlign: 'center', lineHeight: 20 }}>
                  {t('forgot.noEmailNotice')}
                </Text>
                <Input
                  label={t('forgot.identifier')}
                  value={identifier}
                  onChangeText={(value) => { setIdentifier(value); setErrorMessage(''); }}
                  keyboardType="default"
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="username"
                  textContentType="username"
                  maxLength={254}
                  leading={<AppIcon name="profile" size={18} color={colors.mutedText} />}
                  error={identifier.length > 0 && !identifierIsValid ? t('forgot.invalidIdentifier') : ''}
                />
                {errorMessage ? <Text accessibilityRole="alert" style={{ color: colors.danger }}>{errorMessage}</Text> : null}
                <Button
                  label={t('forgot.submitIdentifier')}
                  onPress={() => void requestCode()}
                  loading={submitting}
                  disabled={!isOnline || !identifierIsValid || submitting}
                />
              </>
            ) : null}

            {step === 'code' ? (
              <>
                <Text style={{ color: colors.mutedText, fontSize: typography.secondary, textAlign: 'center', lineHeight: 22 }}>
                  {t('forgot.codeDescription')}
                </Text>
                <Text style={{ color: colors.mutedText, fontSize: typography.caption, textAlign: 'center' }}>
                  {t('forgot.neutralResponse')}
                </Text>
                <Text style={{ color: codeSeconds > 0 ? colors.mutedText : colors.danger, fontSize: typography.caption, textAlign: 'center' }}>
                  {codeSeconds > 0
                    ? t('forgot.codeExpiresIn', { minutes: Math.floor(codeSeconds / 60), seconds: codeSeconds % 60 })
                    : t('forgot.codeExpired')}
                </Text>
                <CodeInput
                  label={t('forgot.code')}
                  value={code}
                  onChangeText={(value) => { setCode(value); setErrorMessage(''); }}
                  invalid={Boolean(errorMessage)}
                />
                {errorMessage ? <Text accessibilityRole="alert" style={{ color: colors.danger, textAlign: 'center' }}>{errorMessage}</Text> : null}
                <Button
                  label={t('forgot.confirmCode')}
                  onPress={() => void verifyCode()}
                  loading={submitting}
                  disabled={!isOnline || code.length !== 6 || codeSeconds === 0 || submitting}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: !isOnline || resendSeconds > 0 || submitting }}
                  disabled={!isOnline || resendSeconds > 0 || submitting}
                  onPress={() => void resendCode()}
                  style={{ minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                >
                  <Text style={{ color: resendSeconds > 0 ? colors.mutedText : colors.primary, fontSize: typography.secondary, fontFamily: 'Inter_600SemiBold' }}>
                    {resendSeconds > 0
                      ? t('forgot.resendIn', { seconds: resendSeconds })
                      : t('forgot.resend')}
                  </Text>
                </Pressable>
              </>
            ) : null}

            {step === 'password' ? (
              <>
                <Text style={{ color: codeSeconds > 0 ? colors.mutedText : colors.danger, fontSize: typography.caption, textAlign: 'center' }}>
                  {codeSeconds > 0
                    ? t('forgot.resetTokenExpiresIn', { minutes: Math.floor(codeSeconds / 60), seconds: codeSeconds % 60 })
                    : t('forgot.resetTokenExpired')}
                </Text>
                <Input
                  label={t('forgot.newPassword')}
                  value={newPassword}
                  onChangeText={(value) => { setNewPassword(value); setErrorMessage(''); }}
                  secureTextEntry={!passwordVisible}
                  autoComplete="new-password"
                  textContentType="newPassword"
                  maxLength={128}
                  error={newPassword.length > 0 && newPassword.length < 8 ? t('forgot.passwordMinimum') : ''}
                  trailing={(
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={passwordVisible ? t('forgot.hidePassword') : t('forgot.showPassword')}
                      onPress={() => setPasswordVisible((visible) => !visible)}
                      style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                    >
                      <Text style={{ color: colors.primary, fontSize: typography.caption }}>
                        {passwordVisible ? t('forgot.hidePassword') : t('forgot.showPassword')}
                      </Text>
                    </Pressable>
                  )}
                />
                <View accessibilityLabel={t('forgot.passwordStrength', { strength: t(`forgot.strengthLevels.${['empty', 'weak', 'medium', 'strong'][strength]}`) })} style={{ gap: spacing.xs }}>
                  <View style={{ flexDirection: 'row', gap: spacing.xs }} accessibilityElementsHidden>
                    {[1, 2, 3].map((level) => (
                      <View key={level} style={{
                        flex: 1,
                        height: 4,
                        borderRadius: radii.pill,
                        backgroundColor: strength >= level
                          ? strength === 1 ? colors.danger : strength === 2 ? colors.accent : colors.primary
                          : colors.border,
                      }} />
                    ))}
                  </View>
                  <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
                    {newPassword.length < 8
                      ? t('forgot.passwordMinimum')
                      : strength === 1
                        ? t('forgot.strengthWeakHint')
                        : strength === 2
                          ? t('forgot.strengthMediumHint')
                          : t('forgot.strengthStrongHint')}
                  </Text>
                </View>
                <Input
                  label={t('forgot.confirmPassword')}
                  value={confirmation}
                  onChangeText={(value) => { setConfirmation(value); setErrorMessage(''); }}
                  secureTextEntry={!confirmationVisible}
                  autoComplete="new-password"
                  textContentType="newPassword"
                  maxLength={128}
                  error={confirmation.length > 0 && !confirmationMatches ? t('forgot.passwordMismatch') : ''}
                  trailing={(
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={confirmationVisible ? t('forgot.hidePassword') : t('forgot.showPassword')}
                      onPress={() => setConfirmationVisible((visible) => !visible)}
                      style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                    >
                      <Text style={{ color: colors.primary, fontSize: typography.caption }}>
                        {confirmationVisible ? t('forgot.hidePassword') : t('forgot.showPassword')}
                      </Text>
                    </Pressable>
                  )}
                />
                {errorMessage ? <Text accessibilityRole="alert" style={{ color: colors.danger }}>{errorMessage}</Text> : null}
                <Button
                  label={t('forgot.submitPassword')}
                  onPress={() => void resetPassword()}
                  loading={submitting}
                  disabled={!isOnline || codeSeconds === 0 || !resetToken || newPassword.length < 8 || !confirmationMatches || submitting}
                />
                {errorMessage ? <Text accessibilityRole="alert" style={{ color: colors.danger, textAlign: 'center' }}>{errorMessage}</Text> : null}
                {codeSeconds === 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setStep('email');
                      setErrorMessage('');
                      setResetToken('');
                    }}
                    style={{ minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                  >
                    <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
                      {t('forgot.startOver')}
                    </Text>
                  </Pressable>
                ) : null}
              </>
            ) : null}

            {step === 'success' ? (
              <Animated.View entering={ZoomIn.duration(animation.normal)} style={{ alignItems: 'center', gap: spacing.md, paddingVertical: spacing.lg }}>
                <AppIcon name="checkCircle" size={64} color={colors.primary} />
                <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.body, textAlign: 'center' }}>
                  {t('forgot.success')}
                </Text>
              </Animated.View>
            ) : null}

            {step !== 'success' ? (
              <Link href="/(auth)/login" asChild>
                <Pressable accessibilityRole="link" style={{ minHeight: 44, alignItems: 'center', justifyContent: 'center' }}>
                  <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
                    {t('forgot.backToLogin')}
                  </Text>
                </Pressable>
              </Link>
            ) : null}
          </Animated.View>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}
