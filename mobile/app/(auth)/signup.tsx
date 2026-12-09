import { Link, Redirect, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  type TextInput,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { FadeIn, ZoomIn } from 'react-native-reanimated';
import { authApi, getApiErrorMessage, ApiClientError } from '../../src/api/client';
import { AdinkraPattern } from '../../src/components/AdinkraPattern';
import { Button } from '../../src/components/Button';
import { AppIcon } from '../../src/components/AppIcon';
import { Input } from '../../src/components/Input';
import { passwordStrength } from '../../src/lib/password-strength';
import { useAuthStore } from '../../src/store/auth';
import { useTheme } from '../../src/theme/ThemeProvider';
import { animation, radii, spacing, typography } from '../../src/theme/tokens';
import { LanguageSwitcherButton } from '../../src/components/LanguageSelector';
import { useTranslation } from 'react-i18next';
import { useLanguageSwitcher } from '../../src/i18n/useLanguageSwitcher';
import { TERMS_VERSION } from '../../src/config/legal';
import { readLegalAcceptance } from '../../src/legal/termsAcceptance';

const usernamePattern = /^[a-z0-9._]{3,20}$/;
const emailSchema = z.string().trim().toLowerCase().max(254).email();

type Availability = 'idle' | 'checking' | 'available' | 'taken' | 'error';

export default function SignupScreen() {
  const { t } = useTranslation('auth');
  const { currentLanguage } = useLanguageSwitcher();
  const { colors } = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const accessToken = useAuthStore((state) => state.accessToken);
  const setSession = useAuthStore((state) => state.setSession);
  const passwordInput = useRef<TextInput>(null);
  const confirmationInput = useRef<TextInput>(null);
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [availability, setAvailability] = useState<Availability>('idle');
  const [availabilityMessage, setAvailabilityMessage] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [confirmationVisible, setConfirmationVisible] = useState(false);
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [usernameTouched, setUsernameTouched] = useState(false);
  const [emailTouched, setEmailTouched] = useState(false);
  const [completedSignup, setCompletedSignup] = useState(false);

  const normalizedUsername = username.trim().toLowerCase();
  const normalizedEmail = email.trim().toLowerCase();
  const usernameIsValid = usernamePattern.test(normalizedUsername);
  const emailIsValid = emailSchema.safeParse(email).success;
  const usernameError = usernameTouched && normalizedUsername && !usernameIsValid
    ? t('signup.usernameFormat')
    : availability === 'taken'
      ? t('signup.usernameTaken')
      : availability === 'error'
        ? availabilityMessage
        : '';
  const strength = useMemo(() => passwordStrength(password), [password]);
  const emailError = emailTouched && !emailIsValid
    ? normalizedEmail ? t('signup.emailInvalid') : t('signup.emailRequired')
    : '';
  const confirmationMatches = Boolean(confirmation) && confirmation === password;
  const confirmationError = confirmation && !confirmationMatches
    ? t('signup.passwordMismatch')
    : '';
  const canSubmit = usernameIsValid
    && availability === 'available'
    && emailIsValid
    && password.length >= 8
    && confirmationMatches
    && !submitting
    && !success;

  useEffect(() => {
    if (!usernameIsValid || submitting || success) {
      setAvailability('idle');
      setAvailabilityMessage('');
      return;
    }

    let current = true;
    setAvailability('checking');
    setAvailabilityMessage('');
    const timer = setTimeout(() => {
      void authApi.checkUsernameAvailability(normalizedUsername).then((available) => {
        if (!current) return;
        setAvailability(available ? 'available' : 'taken');
        setAvailabilityMessage(available ? t('signup.usernameAvailable') : t('signup.usernameTaken'));
      }).catch((error: unknown) => {
        if (!current) return;
        setAvailability('error');
        setAvailabilityMessage(getApiErrorMessage(error, t('signup.usernameCheckFailed')));
      });
    }, 400);

    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [normalizedUsername, usernameIsValid, submitting, success, t]);

  if (accessToken && !completedSignup) return <Redirect href="/(app)/(tabs)" />;

  const submitSignup = async () => {
    setUsernameTouched(true);
    setEmailTouched(true);
    setFormError('');
    if (!usernameIsValid || availability !== 'available') {
      if (availability === 'taken') setFormError(t('signup.chooseAvailableUsername'));
      else if (availability === 'error') setFormError(availabilityMessage);
      else setFormError(t('signup.usernamePending'));
      return;
    }
    if (!emailIsValid) {
      setFormError(normalizedEmail ? t('signup.emailInvalid') : t('signup.emailRequired'));
      return;
    }
    if (password.length < 8) {
      setFormError(t('signup.passwordMin'));
      return;
    }
    if (!confirmationMatches) {
      setFormError(t('signup.checkPasswordConfirmation'));
      return;
    }

    setSubmitting(true);
    try {
      const legalAcceptance = await readLegalAcceptance();
      if (legalAcceptance?.termsVersion !== TERMS_VERSION) {
        setFormError(t('signup.acceptTerms'));
        router.replace('../welcome');
        setSubmitting(false);
        return;
      }
      const session = await authApi.register({
        username: normalizedUsername,
        email: normalizedEmail,
        password,
        language: currentLanguage,
        termsVersion: legalAcceptance.termsVersion,
        termsAcceptedAt: legalAcceptance.termsAcceptedAt,
      });
      setSuccess(true);
      await new Promise((resolve) => setTimeout(resolve, 650));
      setCompletedSignup(true);
      setSession(session.accessToken, session.user);
      router.replace({
        pathname: './verify-email',
        params: { email: session.user.emailMasked ?? '' },
      });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch((error: unknown) => {
        console.warn('Retour haptique indisponible.', error);
      });
    } catch (error) {
      if (error instanceof ApiClientError && error.code === 'USERNAME_ALREADY_TAKEN') {
        setAvailability('taken');
        setAvailabilityMessage(t('signup.usernameTaken'));
        setFormError(t('signup.usernameJustTaken'));
      } else {
        setFormError(getApiErrorMessage(error, t('signup.createFailed')));
      }
      setSubmitting(false);
    }
  };

  const availabilityLabel = {
    idle: '',
    checking: t('signup.checkingUsername'),
    available: t('signup.usernameAvailable'),
    taken: t('signup.usernameTaken'),
    error: availabilityMessage,
  }[availability];
  const availabilityColor = availability === 'available'
    ? colors.primary
    : availability === 'taken' || availability === 'error'
      ? colors.danger
      : colors.mutedText;

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <AdinkraPattern opacity={0.035} />
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <ScrollView
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: 'center',
            paddingHorizontal: spacing.lg,
            paddingTop: spacing.xl,
            paddingBottom: Math.max(insets.bottom, spacing.xl),
          }}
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
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end' }}>
              <LanguageSwitcherButton />
            </View>
            <View style={{ alignItems: 'center', marginBottom: spacing.sm, gap: spacing.sm }}>
              <View
                accessibilityElementsHidden
                style={{
                  width: 56,
                  height: 56,
                  alignItems: 'center',
                  justifyContent: 'center',
                  borderRadius: radii.lg,
                  backgroundColor: colors.primary,
                }}
              >
                <Text style={{ color: colors.onPrimary, fontFamily: 'Inter_700Bold', fontSize: 30 }}>m</Text>
              </View>
              <Text
                style={{
                  color: colors.primary,
                  fontFamily: 'Inter_700Bold',
                  fontSize: typography.title,
                }}
              >
                mboa
              </Text>
              <Text
                accessibilityRole="header"
                style={{
                  color: colors.text,
                  textAlign: 'center',
                  fontFamily: 'Inter_600SemiBold',
                  fontSize: typography.title,
                  lineHeight: typography.titleLineHeight,
                }}
              >
                {t('signup.joinMboa')}
              </Text>
              <Text
                style={{
                  color: colors.mutedText,
                  textAlign: 'center',
                  fontFamily: 'Inter_400Regular',
                  fontSize: typography.secondary,
                }}
              >
                {t('signup.subtitle')}
              </Text>
            </View>

            <Input
              label={t('signup.username')}
              value={username}
              onChangeText={(value) => {
                setUsername(value);
                setUsernameTouched(true);
                setFormError('');
              }}
              onBlur={() => setUsernameTouched(true)}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="username-new"
              textContentType="username"
              maxLength={20}
              returnKeyType="next"
              blurOnSubmit={false}
              onSubmitEditing={() => passwordInput.current?.focus()}
              error={usernameError}
              accessibilityLabel={t('signup.username')}
              trailing={(
                <View
                  accessibilityLabel={availabilityLabel || undefined}
                  accessibilityLiveRegion="polite"
                  style={{
                    minWidth: 44,
                    minHeight: 44,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  {availability === 'checking' ? (
                    <ActivityIndicator accessibilityLabel={availabilityLabel} color={colors.primary} />
                  ) : availability === 'available' ? (
                    <AppIcon name="check" size={22} color={colors.primary} />
                  ) : availability === 'taken' || availability === 'error' ? (
                    <AppIcon name="close" size={22} color={colors.danger} />
                  ) : null}
                </View>
              )}
            />
            {availabilityLabel && availability !== 'taken' && availability !== 'error' ? (
              <Text
                accessibilityLiveRegion="polite"
                style={{ marginTop: -spacing.md, color: availabilityColor, fontSize: typography.caption }}
              >
                {availabilityLabel}
              </Text>
            ) : null}
            {!usernameIsValid && usernameTouched && username.length > 0 ? (
              <Text style={{ marginTop: -spacing.md, color: colors.mutedText, fontSize: typography.caption }}>
                {t('signup.usernameFormat')}
              </Text>
            ) : null}

            <Input
              label={t('signup.email')}
              value={email}
              onChangeText={(value) => {
                setEmail(value);
                setEmailTouched(true);
                setFormError('');
              }}
              onBlur={() => setEmailTouched(true)}
              leading={<AppIcon name="mail" size={18} color={colors.mutedText} />}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="email"
              textContentType="emailAddress"
              maxLength={254}
              returnKeyType="next"
              blurOnSubmit={false}
              onSubmitEditing={() => passwordInput.current?.focus()}
              error={emailError}
              accessibilityLabel={t('signup.email')}
            />
            <Text style={{ marginTop: -spacing.md, color: colors.mutedText, fontSize: typography.caption }}>
              {t('signup.emailHelp')}
            </Text>

            <Input
              label={t('signup.password')}
              value={password}
              inputRef={passwordInput}
              onChangeText={(value) => {
                setPassword(value);
                setFormError('');
              }}
              secureTextEntry={!passwordVisible}
              autoComplete="new-password"
              textContentType="newPassword"
              returnKeyType="next"
              blurOnSubmit={false}
              onSubmitEditing={() => confirmationInput.current?.focus()}
              accessibilityLabel={t('signup.password')}
              trailing={(
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={passwordVisible ? t('signup.hidePassword') : t('signup.showPassword')}
                  onPress={() => setPasswordVisible((visible) => !visible)}
                  style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                >
                  <Text style={{ color: colors.primary, fontSize: typography.caption }}>
                    {passwordVisible ? t('signup.hidePassword') : t('signup.showPassword')}
                  </Text>
                </Pressable>
              )}
            />
            <View
              accessibilityLabel={t('signup.passwordStrength', {
                strength: t(`signup.strengthLevels.${['empty', 'weak', 'medium', 'strong'][strength]}`),
              })}
              style={{ gap: spacing.xs, marginTop: -spacing.md }}
            >
              <View style={{ flexDirection: 'row', gap: spacing.xs }} accessibilityElementsHidden>
                {[1, 2, 3].map((level) => (
                  <View
                    key={level}
                    style={{
                      flex: 1,
                      height: 4,
                      borderRadius: radii.pill,
                      backgroundColor: strength >= level
                        ? strength === 1
                          ? colors.danger
                          : strength === 2
                            ? colors.accent
                            : colors.primary
                        : colors.border,
                    }}
                  />
                ))}
              </View>
              <Text style={{ color: colors.mutedText, fontSize: typography.caption }}>
                {password.length < 8
                  ? t('signup.passwordMinimum')
                  : strength === 1
                    ? t('signup.strengthWeakHint')
                    : strength === 2
                      ? t('signup.strengthMediumHint')
                      : t('signup.strengthStrongHint')}
              </Text>
            </View>

            <Input
              label={t('signup.confirmPassword')}
              value={confirmation}
              inputRef={confirmationInput}
              onChangeText={(value) => {
                setConfirmation(value);
                setFormError('');
              }}
              secureTextEntry={!confirmationVisible}
              autoComplete="new-password"
              textContentType="newPassword"
              returnKeyType="done"
              onSubmitEditing={() => void submitSignup()}
              error={confirmationError}
              accessibilityLabel={t('signup.confirmPassword')}
              trailing={(
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={confirmationVisible ? t('signup.hidePassword') : t('signup.showPassword')}
                  onPress={() => setConfirmationVisible((visible) => !visible)}
                  style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                >
                  <Text style={{ color: colors.primary, fontSize: typography.caption }}>
                    {confirmationVisible ? t('signup.hidePassword') : t('signup.showPassword')}
                  </Text>
                </Pressable>
              )}
            />
            {confirmation ? (
              <Text
                accessibilityLiveRegion="polite"
                style={{
                  marginTop: -spacing.md,
                  color: confirmationMatches ? colors.primary : colors.danger,
                  fontSize: typography.caption,
                }}
              >
                {confirmationMatches ? t('signup.passwordsMatch') : confirmationError}
              </Text>
            ) : null}

            {formError ? (
              <Text
                accessibilityRole="alert"
                accessibilityLiveRegion="assertive"
                style={{
                  color: colors.danger,
                  textAlign: 'center',
                  fontFamily: 'Inter_500Medium',
                  fontSize: typography.secondary,
                }}
              >
                {formError}
              </Text>
            ) : null}

            {success ? (
              <Animated.View
                entering={ZoomIn.duration(animation.normal)}
                accessibilityRole="alert"
                style={{ alignItems: 'center', gap: spacing.sm, paddingVertical: spacing.sm }}
              >
                <View
                  style={{
                    width: 48,
                    height: 48,
                    alignItems: 'center',
                    justifyContent: 'center',
                    borderRadius: radii.pill,
                    backgroundColor: colors.primarySoft,
                  }}
                >
                  <AppIcon name="check" size={28} color={colors.primary} />
                </View>
                <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
                  {t('signup.welcome')}
                </Text>
              </Animated.View>
            ) : (
              <Button
                label={t('signup.submit')}
                onPress={() => void submitSignup()}
                accessibilityLabel={t('signup.submit')}
                loading={submitting}
                disabled={!canSubmit}
              />
            )}

            <View style={{ flexDirection: 'row', justifyContent: 'center', gap: spacing.xs }}>
              <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
                {t('signup.alreadyHaveAccount')}
              </Text>
              <Link href="/(auth)/login" asChild>
                <Pressable
                  accessibilityRole="link"
                  accessibilityLabel={t('signup.loginLink')}
                  style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.xs }}
                >
                  <Text
                    style={{
                      color: colors.primary,
                      fontFamily: 'Inter_600SemiBold',
                      fontSize: typography.secondary,
                    }}
                  >
                    {t('login.title')}
                  </Text>
                </Pressable>
              </Link>
            </View>
          </Animated.View>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}
