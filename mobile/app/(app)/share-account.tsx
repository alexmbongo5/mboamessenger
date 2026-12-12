import { useRef, useState } from 'react';
import {
  Alert,
  Image,
  Platform,
  Share,
  Text,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Sharing from 'expo-sharing';
import QRCode from 'react-native-qrcode-svg';
import ViewShot, { captureRef, type ViewShotRef } from 'react-native-view-shot';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { Button } from '../../src/components/Button';
import { Header } from '../../src/components/Header';
import { Avatar } from '../../src/components/Avatar';
import { useAuthStore } from '../../src/store/auth';
import { getPublicAccountUrl } from '../../src/share/accountLinks';
import { useTheme } from '../../src/theme/ThemeProvider';
import { radii, spacing, typography } from '../../src/theme/tokens';

function initials(value: string): string {
  return value.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0].toUpperCase()).join('');
}

export default function ShareAccountScreen() {
  const { t } = useTranslation('profile');
  const { colors } = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const user = useAuthStore((state) => state.user);
  const cardRef = useRef<ViewShotRef>(null);
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);

  if (!user?.username) return null;
  const accountUrl = getPublicAccountUrl(user.username);
  const avatarSource = user.avatarUrl ? { uri: user.avatarUrl } : undefined;

  const copyLink = async () => {
    try {
      await Clipboard.setStringAsync(accountUrl);
      setFeedback(t('share.linkCopied'));
    } catch (error) {
      console.error('Impossible de copier le lien du compte.', error);
      setFeedback(t('share.actionFailed'));
    }
  };

  const shareLink = async () => {
    try {
      await Share.share({ message: accountUrl, url: accountUrl, title: t('share.shareAccount') });
    } catch (error) {
      console.error('Impossible de partager le lien du compte.', error);
      setFeedback(t('share.actionFailed'));
    }
  };

  const captureCard = async () => {
    if (!cardRef.current) throw new Error('La carte du QR code n’est pas prête.');
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    return captureRef(cardRef.current, { format: 'png', quality: 1, result: 'tmpfile' });
  };

  const shareImage = async () => {
    setBusy(true);
    setFeedback('');
    try {
      const uri = await captureCard();
      if (!await Sharing.isAvailableAsync()) {
        setFeedback(t('share.imageSharingUnavailable'));
        return;
      }
      await Sharing.shareAsync(uri, {
        mimeType: 'image/png',
        dialogTitle: t('share.shareQrCard'),
        UTI: 'public.png',
      });
    } catch (error) {
      console.error('Impossible de créer ou partager la carte QR.', error);
      setFeedback(t('share.imageFailed'));
    } finally {
      setBusy(false);
    }
  };

  const saveImage = async () => {
    if (Platform.OS === 'web') {
      setFeedback(t('share.imageSharingUnavailable'));
      return;
    }
    setBusy(true);
    setFeedback('');
    try {
      const { Album, Asset, requestPermissionsAsync } = await import('expo-media-library');
      const permission = await requestPermissionsAsync(true);
      if (!permission.granted) {
        setFeedback(t('share.galleryPermission'));
        return;
      }
      const uri = await captureCard();
      const album = await Album.get('Mboa');
      const asset = await Asset.create(uri, album ?? undefined);
      if (!album) await Album.create('Mboa', [asset]);
      setFeedback(t('share.imageSaved'));
    } catch (error) {
      console.error('Impossible d’enregistrer la carte QR.', error);
      setFeedback(t('share.imageFailed'));
    } finally {
      setBusy(false);
    }
  };

  const chooseImageAction = () => {
    Alert.alert(t('share.qrCard'), t('share.imageActionPrompt'), [
      { text: t('share.shareQrCard'), onPress: () => void shareImage() },
      { text: t('share.saveQrCard'), onPress: () => void saveImage() },
      { text: t('actions.cancel'), style: 'cancel' },
    ]);
  };

  return (
    <View style={{ flex: 1, paddingTop: insets.top, backgroundColor: colors.background }}>
      <Header title={t('share.shareAccount')} />
      <View style={{ flex: 1, alignItems: 'center', padding: spacing.lg, gap: spacing.md }}>
        <ViewShot
          ref={cardRef}
          options={{ format: 'png', quality: 1 }}
          style={{ width: '100%', maxWidth: 420, borderRadius: radii.xl, backgroundColor: '#FFFFFF' }}
        >
          <View
            collapsable={false}
            style={{
              alignItems: 'center',
              gap: spacing.md,
              padding: spacing.xl,
              borderRadius: radii.xl,
              borderWidth: 1,
              borderColor: '#DDE6DF',
              backgroundColor: '#FFFFFF',
            }}
          >
            {avatarSource ? (
              <Image
                source={avatarSource}
                accessibilityLabel={t('share.profilePhoto')}
                style={{ width: 84, height: 84, borderRadius: radii.pill, backgroundColor: '#E8EFEA' }}
                onError={() => setFeedback(t('share.photoUnavailable'))}
              />
            ) : (
              <Avatar name={user.displayName} initials={initials(user.displayName)} size={84} />
            )}
            <Text style={{ color: '#183B28', fontFamily: 'Inter_700Bold', fontSize: typography.title, textAlign: 'center' }}>
              {user.displayName}
            </Text>
            <Text style={{ color: '#4C6655', fontFamily: 'Inter_500Medium', fontSize: typography.body }}>
              @{user.username}
            </Text>
            <View style={{ padding: spacing.sm, backgroundColor: '#FFFFFF' }}>
              <QRCode
                value={accountUrl}
                size={212}
                color="#102A1B"
                backgroundColor="#FFFFFF"
                ecl="H"
              />
            </View>
            <Text style={{ color: '#4C6655', fontSize: typography.caption, textAlign: 'center' }}>
              {t('share.scanHint')}
            </Text>
          </View>
        </ViewShot>

        <View style={{ width: '100%', maxWidth: 420, gap: spacing.sm }}>
          <Button label={t('share.shareLink')} onPress={() => void shareLink()} />
          <Button label={t('share.copyLink')} variant="outline" onPress={() => void copyLink()} />
          <Button
            label={t('share.imageAction')}
            variant="outline"
            disabled={busy || Platform.OS === 'web'}
            loading={busy}
            onPress={chooseImageAction}
          />
          <Button label={t('share.scanQr')} variant="text" onPress={() => router.push('/(app)/scan-account')} />
        </View>
        {feedback ? (
          <Text accessibilityRole="alert" style={{ color: colors.mutedText, fontSize: typography.secondary, textAlign: 'center' }}>
            {feedback}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
