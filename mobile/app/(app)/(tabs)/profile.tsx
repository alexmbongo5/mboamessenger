import { useEffect, useState } from 'react';
import { z } from 'zod';
import * as ImagePicker from 'expo-image-picker';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import { useRouter } from 'expo-router';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { FadeInDown } from 'react-native-reanimated';
import {
  authApi,
  ApiClientError,
  beginClientAction,
  finishClientAction,
  getApiErrorMessage,
  logClientAction,
  profileApi,
} from '../../../src/api/client';
import { Avatar } from '../../../src/components/Avatar';
import { AppIcon } from '../../../src/components/AppIcon';
import { Username } from '../../../src/components/Username';
import { Button } from '../../../src/components/Button';
import { CodeInput } from '../../../src/components/CodeInput';
import { Header } from '../../../src/components/Header';
import { Input } from '../../../src/components/Input';
import { Toast } from '../../../src/components/Toast';
import { useAuthStore } from '../../../src/store/auth';
import { useTheme } from '../../../src/theme/ThemeProvider';
import { radii, spacing, typography } from '../../../src/theme/tokens';
import { useTranslation } from 'react-i18next';
import { useNetworkAvailability } from '../../../src/hooks/useNetworkAvailability';

function initials(value: string): string {
  return value.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0].toUpperCase()).join('');
}

type EmailMode = 'closed' | 'form' | 'account-code' | 'change-code';
const emailSchema = z.string().trim().toLowerCase().max(254).email();

function mayHaveCommitted(error: unknown): boolean {
  if (!(error instanceof ApiClientError)) return true;
  return error.status === undefined
    || error.status === 0
    || error.status === 408
    || error.status < 400
    || error.status >= 500;
}

export default function ProfileScreen() {
  const { t } = useTranslation('profile');
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { width } = useWindowDimensions();
  const user = useAuthStore((state) => state.user);
  const updateUser = useAuthStore((state) => state.updateUser);
  const accessToken = useAuthStore((state) => state.accessToken);
  const isOnline = useNetworkAvailability();
  const [displayName, setDisplayName] = useState(user?.displayName ?? '');
  const [about, setAbout] = useState(user?.about ?? '');
  const [emailMode, setEmailMode] = useState<EmailMode>('closed');
  const [emailInput, setEmailInput] = useState('');
  const [emailCurrentPassword, setEmailCurrentPassword] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [pendingEmailMasked, setPendingEmailMasked] = useState('');
  const [emailCountdown, setEmailCountdown] = useState(0);
  const [emailError, setEmailError] = useState('');
  const [emailBusy, setEmailBusy] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [editingAbout, setEditingAbout] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [toast, setToast] = useState('');
  const isWide = width >= 720;
  const avatarSource = user?.username === 'mboa.messenger'
    ? require('../../../assets/mboa-logo.png')
    : user?.avatarUrl
      ? { uri: user.avatarUrl }
      : undefined;

  useEffect(() => {
    if (!accessToken) return;
    let active = true;
    profileApi.get(accessToken)
      .then((profile) => {
        if (!active) return;
        updateUser(profile);
        setDisplayName(profile.displayName);
        setAbout(profile.about ?? '');
      })
      .catch((error: unknown) => {
        if (active) setErrorMessage(getApiErrorMessage(error, t('errors.load')));
      })
      .finally(() => { if (active) setIsLoading(false); });
    return () => { active = false; };
  }, [accessToken, updateUser, t]);

  useEffect(() => {
    if (emailCountdown <= 0) return undefined;
    const timer = setInterval(() => setEmailCountdown((value) => Math.max(0, value - 1)), 1000);
    return () => clearInterval(timer);
  }, [emailCountdown]);

  const sendEmailCode = async () => {
    if (!accessToken || !emailSchema.safeParse(emailInput).success || !isOnline || emailBusy) return;
    setEmailBusy(true);
    setEmailError('');
    try {
      const result = await profileApi.requestEmailUpdate(
        {
          email: emailInput.trim().toLowerCase(),
          ...(user?.emailMasked ? { currentPassword: emailCurrentPassword } : {}),
        },
        accessToken,
      );
      setPendingEmailMasked(result.emailMasked ?? '');
      setEmailCode('');
      setEmailCountdown(60);
      setEmailMode('change-code');
      setToast(t('emailRecovery.sent', { email: result.emailMasked ?? '' }));
      setTimeout(() => setToast(''), 3000);
    } catch (error) {
      setEmailError(getApiErrorMessage(error, t('emailRecovery.failed')));
    } finally {
      setEmailBusy(false);
    }
  };

  const resendEmailCode = async () => {
    if (!accessToken || !isOnline || emailCountdown > 0 || emailBusy) return;
    setEmailBusy(true);
    setEmailError('');
    try {
      if (emailMode === 'account-code') {
        await authApi.resendVerification(accessToken);
      } else {
        await profileApi.requestEmailUpdate(
          {
            email: emailInput.trim().toLowerCase(),
            ...(user?.emailMasked ? { currentPassword: emailCurrentPassword } : {}),
          },
          accessToken,
        );
      }
      setEmailCode('');
      setEmailCountdown(60);
    } catch (error) {
      setEmailError(getApiErrorMessage(error, t('emailRecovery.failed')));
      if (error instanceof ApiClientError && error.code === 'CODE_RESEND_WAIT') {
        setEmailCountdown(60);
      }
    } finally {
      setEmailBusy(false);
    }
  };

  const verifyEmailAddress = async () => {
    if (!accessToken || emailCode.length !== 6 || !isOnline || emailBusy) return;
    setEmailBusy(true);
    setEmailError('');
    try {
      if (emailMode === 'account-code') {
        await authApi.verifyEmail(emailCode, accessToken);
        if (user) updateUser({ ...user, emailVerified: true });
      } else {
        const result = await profileApi.verifyEmail(emailCode, accessToken);
        if (user) {
          updateUser({
            ...user,
            emailMasked: result.emailMasked,
            emailVerified: true,
          });
        }
      }
      setEmailMode('closed');
      setEmailInput('');
      setEmailCurrentPassword('');
      setEmailCode('');
      setToast(t('emailRecovery.changed'));
      setTimeout(() => setToast(''), 3000);
    } catch (error) {
      if (error instanceof ApiClientError && error.code === 'INVALID_OR_EXPIRED_CODE') {
        setEmailError(t('emailRecovery.invalidCode'));
      } else {
        setEmailError(getApiErrorMessage(error, t('emailRecovery.codeFailed')));
      }
    } finally {
      setEmailBusy(false);
    }
  };

  const saveProfile = async () => {
    if (!accessToken) return;
    const action = beginClientAction('profile-update');
    let outcome: 'success' | 'error' | 'cancelled' = 'success';
    setIsSaving(true);
    setErrorMessage('');
    try {
      const profile = await profileApi.update({ displayName, about }, accessToken, action);
      logClientAction(action, 'post-processing-start');
      updateUser(profile);
      setDisplayName(profile.displayName);
      setAbout(profile.about ?? '');
      setEditingName(false);
      setEditingAbout(false);
      setToast(t('feedback.saved'));
      setTimeout(() => setToast(''), 2400);
      logClientAction(action, 'success-toast-shown');
      logClientAction(action, 'post-processing-finished');
    } catch (error) {
      outcome = 'error';
      const message = getApiErrorMessage(error, t('errors.save'));
      logClientAction(action, message ? 'error-presented' : 'error-suppressed', {
        code: error instanceof ApiClientError ? error.code : undefined,
        status: error instanceof ApiClientError ? error.status : undefined,
        requestId: error instanceof ApiClientError ? error.requestId : undefined,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      setErrorMessage(message);
    } finally {
      setIsSaving(false);
      finishClientAction(action, outcome);
    }
  };

  const chooseAvatar = async (source: 'camera' | 'library') => {
    if (!accessToken) return;
    const action = beginClientAction('profile-avatar');
    let outcome: 'success' | 'error' | 'cancelled' = 'cancelled';
    setErrorMessage('');
    try {
      const result = source === 'camera'
        ? await ImagePicker.launchCameraAsync({
            mediaTypes: ['images'], quality: 0.82, allowsEditing: true, aspect: [1, 1],
          })
        : await ImagePicker.launchImageLibraryAsync({
            mediaTypes: ['images'], quality: 0.82, allowsEditing: true, aspect: [1, 1],
          });
      if (result.canceled) return;
      const asset = result.assets[0];
      if (!asset?.uri) return;
      const resize = asset.width > asset.height ? { width: 640 } : { height: 640 };
      const optimized = await manipulateAsync(
        asset.uri,
        [{ resize }],
        { compress: 0.82, format: SaveFormat.JPEG },
      );
      setIsUploading(true);
      const avatarUrl = await profileApi.uploadAvatar(optimized.uri, 'image/jpeg', accessToken, action);
      logClientAction(action, 'post-processing-start');
      updateUser({ ...user!, avatarUrl });
      setToast(t('feedback.avatarUpdated'));
      setTimeout(() => setToast(''), 2400);
      logClientAction(action, 'success-toast-shown');
      logClientAction(action, 'post-processing-finished');
      outcome = 'success';
    } catch (error) {
      if (mayHaveCommitted(error)) {
        try {
          const currentProfile = await profileApi.get(accessToken);
          if (currentProfile.avatarUrl && currentProfile.avatarUrl !== (user?.avatarUrl ?? null)) {
            updateUser(currentProfile);
            setToast(t('feedback.avatarUpdated'));
            setTimeout(() => setToast(''), 2400);
            outcome = 'success';
            return;
          }
        } catch (confirmationError) {
          console.warn('Impossible de confirmer la mise à jour de la photo après une réponse ambiguë.', confirmationError);
        }
      }
      outcome = 'error';
      const message = getApiErrorMessage(error, t('errors.avatarUpdate'));
      logClientAction(action, message ? 'error-presented' : 'error-suppressed', {
        code: error instanceof ApiClientError ? error.code : undefined,
        status: error instanceof ApiClientError ? error.status : undefined,
        requestId: error instanceof ApiClientError ? error.requestId : undefined,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      setErrorMessage(message);
    } finally {
      setIsUploading(false);
      finishClientAction(action, outcome);
    }
  };

  const fieldStyle = {
    minHeight: 52,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    color: colors.text,
    fontFamily: 'Inter_400Regular',
    fontSize: typography.body,
  } as const;

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: colors.background, paddingTop: insets.top }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <Header
        title={t('title')}
        rightAction={{ label: t('actions.openSettings'), icon: 'settings', onPress: () => router.push('/settings') }}
      />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          alignItems: 'center',
          padding: spacing.xl,
          paddingBottom: Math.max(insets.bottom, spacing.xl),
        }}
      >
        <Animated.View
          entering={FadeInDown.duration(220)}
          style={{
            width: '100%',
            maxWidth: isWide ? 680 : 520,
            alignSelf: 'center',
            alignItems: 'center',
            gap: spacing.xl,
            padding: isWide ? spacing.xxl : 0,
          }}
        >
          <View style={{ alignItems: 'center', gap: spacing.md, paddingVertical: spacing.md }}>
            <View style={{ width: 144, height: 144 }}>
              <Avatar
                name={displayName || t('myProfile')}
                initials={initials(displayName || 'MB')}
                source={avatarSource}
                size={144}
              />
              {user?.username !== 'mboa.messenger' ? <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('avatar.edit')}
                disabled={isUploading}
                onPress={() => {
                  if (Platform.OS === 'web') void chooseAvatar('library');
                  else {
                      Alert.alert(t('avatar.label'), t('avatar.chooseSource'), [
                      { text: t('avatar.camera'), onPress: () => void chooseAvatar('camera') },
                      { text: t('avatar.gallery'), onPress: () => void chooseAvatar('library') },
                      { text: t('actions.cancel'), style: 'cancel' },
                      ]);
                  }
                }}
                style={{
                  position: 'absolute',
                  right: 2,
                  bottom: 2,
                  width: 46,
                  height: 46,
                  borderRadius: radii.pill,
                  borderWidth: 3,
                  borderColor: colors.background,
                  backgroundColor: colors.primary,
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                {isUploading
                  ? <ActivityIndicator color={colors.onPrimary} />
                  : <AppIcon name="camera" size={20} color={colors.onPrimary} />}
              </Pressable> : null}
            </View>
            <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
              {t('avatar.cropHint')}
            </Text>
          </View>

          <View style={{ width: '100%', gap: spacing.sm }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
              <Text style={{ flex: 1, color: colors.mutedText, fontSize: typography.caption, textTransform: 'uppercase' }}>
                {t('displayName.label')}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={editingName ? t('displayName.finishEditing') : t('displayName.edit')}
                onPress={() => setEditingName((value) => !value)}
                style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
              >
                <Text style={{ color: colors.primary, fontSize: 18 }}>✎</Text>
              </Pressable>
            </View>
            {editingName ? (
              <TextInput accessibilityLabel={t('displayName.label')} value={displayName} onChangeText={setDisplayName}
                maxLength={60} autoCapitalize="words" style={fieldStyle} />
            ) : (
              <Username
                name={displayName || '—'}
                isVerified={user?.isVerified}
                fontSize={typography.body}
                style={{ minHeight: 52, padding: spacing.md, borderRadius: radii.md, backgroundColor: colors.surface }}
                textStyle={{ color: colors.text, fontFamily: 'Inter_600SemiBold' }}
              />
            )}
            <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>@{user?.username ?? ''}</Text>
            <View style={{ width: '100%', gap: spacing.sm }}>
              <Button
                label={t('share.shareAccount')}
                onPress={() => router.push('/(app)/share-account')}
              />
              <Button
                label={t('share.scanTitle')}
                variant="outline"
                onPress={() => router.push('/(app)/scan-account')}
              />
            </View>
          </View>

          <View style={{
            width: '100%',
            gap: spacing.md,
            padding: spacing.md,
            borderRadius: radii.lg,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface,
          }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm }}>
              <AppIcon name="mail" size={18} color={colors.primary} />
              <Text style={{ flex: 1, color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
                {t('emailRecovery.title')}
              </Text>
              <Text style={{
                color: user?.emailVerified ? colors.primary : colors.accent,
                fontSize: typography.caption,
                fontFamily: 'Inter_600SemiBold',
              }}>
                {user?.emailVerified ? t('emailRecovery.verified') : t('emailRecovery.notVerified')}
              </Text>
            </View>
            <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
              {user?.emailMasked ?? t('emailRecovery.missing')}
            </Text>
            {!user?.emailVerified && user?.emailMasked && emailMode === 'closed' ? (
              <Text style={{ color: colors.accent, fontSize: typography.caption }}>
                {t('emailRecovery.unverified')}
              </Text>
            ) : null}
            {emailMode === 'closed' ? (
              <>
                <Button
                  label={user?.emailMasked ? t('emailRecovery.edit') : t('emailRecovery.add')}
                  variant="outline"
                  onPress={() => {
                    setEmailInput('');
                    setEmailCurrentPassword('');
                    setEmailError('');
                    setEmailMode('form');
                  }}
                  accessibilityLabel={user?.emailMasked ? t('emailRecovery.edit') : t('emailRecovery.add')}
                />
                {!user?.emailVerified && user?.emailMasked ? (
                  <Button
                    label={t('emailRecovery.verifyCode')}
                    variant="secondary"
                    onPress={() => { setEmailCode(''); setEmailError(''); setEmailMode('account-code'); }}
                    accessibilityLabel={t('emailRecovery.verifyCode')}
                  />
                ) : null}
              </>
            ) : null}
            {emailMode === 'form' ? (
              <>
                <Input
                  label={t('emailRecovery.emailLabel')}
                  value={emailInput}
                  onChangeText={(value) => { setEmailInput(value); setEmailError(''); }}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="email"
                  textContentType="emailAddress"
                  maxLength={254}
                  leading={<AppIcon name="mail" size={18} color={colors.mutedText} />}
                  error={emailInput.length > 0 && !emailSchema.safeParse(emailInput).success
                    ? t('emailRecovery.emailInvalid')
                    : ''}
                />
                <Text style={{ marginTop: -spacing.md, color: colors.mutedText, fontSize: typography.caption }}>
                  {t('emailRecovery.emailHelp')}
                </Text>
                {user?.emailMasked ? (
                  <Input
                    label={t('emailRecovery.currentPassword')}
                    value={emailCurrentPassword}
                    onChangeText={setEmailCurrentPassword}
                    secureTextEntry
                    autoComplete="current-password"
                    textContentType="password"
                  />
                ) : null}
                {emailError ? <Text accessibilityRole="alert" style={{ color: colors.danger, fontSize: typography.secondary }}>{emailError}</Text> : null}
                <Button
                  label={t('emailRecovery.sendCode')}
                  onPress={() => void sendEmailCode()}
                  loading={emailBusy}
                  disabled={!isOnline || !emailSchema.safeParse(emailInput).success || (Boolean(user?.emailMasked) && !emailCurrentPassword) || emailBusy}
                />
                <Button
                  label={t('emailRecovery.cancel')}
                  variant="secondary"
                  onPress={() => { setEmailMode('closed'); setEmailError(''); }}
                />
              </>
            ) : null}
            {emailMode === 'account-code' || emailMode === 'change-code' ? (
              <>
                <Text style={{ color: colors.mutedText, fontSize: typography.secondary, textAlign: 'center' }}>
                  {emailMode === 'change-code'
                    ? t('emailRecovery.codeDescription', { email: pendingEmailMasked })
                    : t('emailRecovery.codeDescription', { email: user?.emailMasked ?? '' })}
                </Text>
                <CodeInput
                  label={t('emailRecovery.codeLabel')}
                  value={emailCode}
                  onChangeText={(value) => { setEmailCode(value); setEmailError(''); }}
                  invalid={Boolean(emailError)}
                />
                {emailError ? <Text accessibilityRole="alert" style={{ color: colors.danger, fontSize: typography.secondary }}>{emailError}</Text> : null}
                <Button
                  label={t('emailRecovery.verifyCode')}
                  onPress={() => void verifyEmailAddress()}
                  loading={emailBusy}
                  disabled={!isOnline || emailCode.length !== 6 || emailBusy}
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: !isOnline || emailCountdown > 0 || emailBusy }}
                  disabled={!isOnline || emailCountdown > 0 || emailBusy}
                  onPress={() => void resendEmailCode()}
                  style={{ minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
                >
                  <Text style={{ color: emailCountdown > 0 ? colors.mutedText : colors.primary, fontSize: typography.secondary }}>
                    {emailCountdown > 0
                      ? t('emailRecovery.resendIn', { seconds: emailCountdown })
                      : t('emailRecovery.resend')}
                  </Text>
                </Pressable>
                <Button
                  label={t('emailRecovery.cancel')}
                  variant="secondary"
                  onPress={() => { setEmailMode('closed'); setEmailError(''); }}
                />
              </>
            ) : null}
          </View>

          <View style={{ width: '100%', gap: spacing.sm }}>
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              <Text style={{ flex: 1, color: colors.mutedText, fontSize: typography.caption, textTransform: 'uppercase' }}>
                {t('about.label')}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={editingAbout ? t('about.finishEditing') : t('about.edit')}
                onPress={() => setEditingAbout((value) => !value)}
                style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
              >
                <Text style={{ color: colors.primary, fontSize: 18 }}>✎</Text>
              </Pressable>
            </View>
            {editingAbout ? (
              <TextInput accessibilityLabel={t('about.label')} value={about} onChangeText={setAbout}
                maxLength={140} multiline style={[fieldStyle, { minHeight: 92, textAlignVertical: 'top', paddingTop: spacing.md }]} />
            ) : (
              <Text style={{ minHeight: 52, padding: spacing.md, borderRadius: radii.md, backgroundColor: colors.surface, color: about ? colors.text : colors.mutedText, fontSize: typography.body }}>
                {about || t('about.empty')}
              </Text>
            )}
          </View>

          {errorMessage ? (
            <Text accessibilityRole="alert" style={{ width: '100%', color: colors.danger, fontSize: typography.secondary }}>
              {errorMessage}
            </Text>
          ) : null}
          {(editingName || editingAbout) ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ busy: isSaving, disabled: isSaving || isLoading }}
              disabled={isSaving || isLoading}
              onPress={() => void saveProfile()}
              style={{ minHeight: 52, width: '100%', borderRadius: radii.md, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center' }}
            >
              {isSaving
                ? <ActivityIndicator color={colors.onPrimary} />
                : <Text style={{ color: colors.onPrimary, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>{t('actions.save')}</Text>}
            </Pressable>
          ) : null}
          {isLoading ? <ActivityIndicator color={colors.primary} /> : null}
        </Animated.View>
      </ScrollView>
      <Toast message={toast} visible={Boolean(toast)} tone="success" />
    </KeyboardAvoidingView>
  );
}
