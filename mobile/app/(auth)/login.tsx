import { Link, Redirect, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import * as Network from 'expo-network';
import { useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  type TextInput,
} from 'react-native';
import Animated, {
  FadeIn,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { authApi, ApiClientError, getApiErrorMessage, profileApi } from '../../src/api/client';
import { AdinkraPattern } from '../../src/components/AdinkraPattern';
import { Button } from '../../src/components/Button';
import { Input } from '../../src/components/Input';
import { useAuthStore } from '../../src/store/auth';
import { useTheme } from '../../src/theme/ThemeProvider';
import { animation, radii, spacing, typography } from '../../src/theme/tokens';
import { LanguageSwitcherButton } from '../../src/components/LanguageSelector';
import { useTranslation } from 'react-i18next';

const usernamePattern = /^[a-z0-9._]{3,24}$/;

export default function LoginScreen() {
  const { t } = useTranslation('auth');
  const { colors } = useTheme();
  const router = useRouter();
  const accessToken = useAuthStore((state) => state.accessToken);
  const setSession = useAuthStore((state) => state.setSession);
  const languagePreference = useAuthStore((state) => state.languagePreference);
  const usernameInput = useRef<TextInput>(null);
  const passwordInput = useRef<TextInput>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [usernameError, setUsernameError] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [passwordVisible, setPasswordVisible] = useState(false);
  const translateX = useSharedValue(0);
  const formAnimation = useAnimatedStyle(() => ({
    transform: [{ translateX: translateX.value }],
  }));

  if (accessToken) return <Redirect href="/(app)/(tabs)" />;

  const shakeForm = () => {
    translateX.value = withSequence(
      withTiming(-8, { duration: animation.fast / 3 }),
      withTiming(8, { duration: animation.fast / 3 }),
      withTiming(-6, { duration: animation.fast / 3 }),
      withTiming(6, { duration: animation.fast / 3 }),
      withTiming(0, { duration: animation.fast / 3 }),
    );
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch((error: unknown) => {
      console.warn('Retour haptique indisponible.', error);
    });
  };

  const submitLogin = async () => {
    setFormError('');
    const normalizedUsername = username.trim().toLowerCase();
    const nextUsernameError = !normalizedUsername
      ? t('login.usernameRequired')
      : !usernamePattern.test(normalizedUsername)
        ? t('login.usernameInvalid')
        : '';
    const nextPasswordError = password ? '' : t('login.passwordRequired');
    setUsernameError(nextUsernameError);
    setPasswordError(nextPasswordError);
    if (nextUsernameError || nextPasswordError) return;

    setSubmitting(true);
    try {
      const networkState = await Network.getNetworkStateAsync();
      if (networkState.isConnected === false || networkState.isInternetReachable === false) {
        throw new ApiClientError('OFFLINE', t('login.offline'));
      }
      const session = await authApi.login({ username: normalizedUsername, password });
      let user = session.user;
      if (languagePreference === 'fr' || languagePreference === 'en') {
        const selectedLanguage = languagePreference;
        if (selectedLanguage !== user.language) {
          try {
            const profile = await profileApi.update({ language: selectedLanguage }, session.accessToken);
            user = { ...user, ...profile };
          } catch (error) {
            console.warn('Unable to save the selected login language to the account.', error);
          }
        }
      }
      setSession(session.accessToken, user);
      router.replace('/(app)/(tabs)');
    } catch (error) {
      setFormError(getApiErrorMessage(error, t('login.failed')));
      shakeForm();
    } finally {
      setSubmitting(false);
    }
  };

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
            paddingVertical: spacing.xl,
          }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        >
          <Animated.View
            entering={FadeIn.duration(animation.normal)}
            style={[
              {
                width: '100%',
                maxWidth: 420,
                alignSelf: 'center',
                padding: spacing.xl,
                borderRadius: radii.xl,
                backgroundColor: colors.surface,
                gap: spacing.lg,
              },
              formAnimation,
            ]}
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
                <Text style={{ color: colors.onPrimary, fontFamily: 'Inter_700Bold', fontSize: 30 }}>
                  m
                </Text>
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
                {t('login.welcome')}
              </Text>
              <Text
                style={{
                  color: colors.mutedText,
                  textAlign: 'center',
                  fontFamily: 'Inter_400Regular',
                  fontSize: typography.secondary,
                }}
              >
                {t('login.subtitle')}
              </Text>
            </View>

            <Input
              label={t('login.username')}
              value={username}
              inputRef={usernameInput}
              onChangeText={(value) => {
                setUsername(value);
                setFormError('');
                const normalized = value.trim().toLowerCase();
                setUsernameError(
                  normalized && !usernamePattern.test(normalized)
                    ? t('login.usernameInvalid')
                    : '',
                );
              }}
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="username"
              textContentType="username"
              returnKeyType="next"
              blurOnSubmit={false}
              onSubmitEditing={() => passwordInput.current?.focus()}
              maxLength={24}
              error={usernameError}
              accessibilityLabel={t('login.username')}
            />
            <Input
              label={t('login.password')}
              value={password}
              inputRef={passwordInput}
              onChangeText={(value) => {
                setPassword(value);
                setPasswordError(value ? '' : t('login.passwordRequired'));
                setFormError('');
              }}
              secureTextEntry={!passwordVisible}
              autoComplete="current-password"
              textContentType="password"
              returnKeyType="done"
              onSubmitEditing={() => void submitLogin()}
              error={passwordError}
              accessibilityLabel={t('login.password')}
              trailing={(
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={passwordVisible ? t('login.hidePassword') : t('login.showPassword')}
                  accessibilityState={{ checked: passwordVisible }}
                  onPress={() => setPasswordVisible((visible) => !visible)}
                  style={{
                    minWidth: 44,
                    minHeight: 44,
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text style={{ color: colors.primary, fontSize: typography.caption }}>
                    {passwordVisible ? t('login.hidePassword') : t('login.showPassword')}
                  </Text>
                </Pressable>
              )}
            />
            <Link href="./forgot-password" asChild>
              <Pressable
                accessibilityRole="link"
                accessibilityLabel={t('login.forgotPassword')}
                style={{ minHeight: 44, alignSelf: 'flex-end', justifyContent: 'center' }}
              >
                <Text style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.caption }}>
                  {t('login.forgotPassword')}
                </Text>
              </Pressable>
            </Link>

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

            <Button
              label={t('login.submit')}
              onPress={() => void submitLogin()}
              accessibilityLabel={t('login.submit')}
              loading={submitting}
              disabled={submitting}
            />

            <View style={{ flexDirection: 'row', justifyContent: 'center', gap: spacing.xs }}>
              <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
                {t('login.newToMboa')}
              </Text>
              <Link href="/(auth)/signup" asChild>
                <Text
                  accessibilityRole="link"
                  style={{ color: colors.primary, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}
                >
                  {t('login.signupLink')}
                </Text>
              </Link>
            </View>
          </Animated.View>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}
