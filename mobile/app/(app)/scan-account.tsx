import { CameraView, useCameraPermissions } from 'expo-camera';
import { Stack, useRouter } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { AppIconButton } from '../../src/components/AppIconButton';
import { Button } from '../../src/components/Button';
import { parseSharedAccountUrl } from '../../src/share/accountLinks';
import { useTheme } from '../../src/theme/ThemeProvider';
import { spacing, typography } from '../../src/theme/tokens';

export default function ScanAccountScreen() {
  const { t } = useTranslation('profile');
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const [permission, requestPermission] = useCameraPermissions();
  const [scanned, setScanned] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');

  const handleScan = ({ data }: { data: string }) => {
    if (scanned) return;
    const username = parseSharedAccountUrl(data);
    setScanned(true);
    if (!username) {
      setErrorMessage(t('share.invalidQr'));
      return;
    }
    router.replace({ pathname: '/u/[username]', params: { username } });
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Stack.Screen options={{ headerShown: false }} />
      {permission?.granted ? (
        <CameraView
          style={StyleSheet.absoluteFill}
          facing="back"
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onBarcodeScanned={scanned ? undefined : handleScan}
        />
      ) : (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl, gap: spacing.lg }}>
          <Text style={{ color: colors.text, fontSize: typography.body, textAlign: 'center' }}>
            {permission ? t('share.cameraPermission') : t('share.cameraLoading')}
          </Text>
          {permission ? (
            <Button label={t('share.allowCamera')} onPress={() => void requestPermission()} />
          ) : (
            <ActivityIndicator color={colors.primary} />
          )}
        </View>
      )}
      <View style={{
        position: 'absolute',
        top: insets.top + spacing.md,
        left: spacing.md,
        right: spacing.md,
        minHeight: 52,
        flexDirection: 'row',
        alignItems: 'center',
        gap: spacing.md,
        padding: spacing.sm,
        borderRadius: 16,
        backgroundColor: '#FFFFFFEE',
      }}>
        <AppIconButton name="back" label={t('actions.back', { ns: 'common' })} onPress={() => router.back()} color={colors.text} />
        <Text style={{ flex: 1, color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
          {t('share.scanTitle')}
        </Text>
      </View>
      {errorMessage ? (
        <View style={{
          position: 'absolute',
          left: spacing.lg,
          right: spacing.lg,
          bottom: Math.max(insets.bottom, spacing.xl),
          gap: spacing.md,
          padding: spacing.lg,
          borderRadius: 16,
          backgroundColor: '#FFFFFF',
        }}>
          <Text accessibilityRole="alert" style={{ color: colors.text, textAlign: 'center', fontSize: typography.secondary }}>
            {errorMessage}
          </Text>
          <Button label={t('share.scanAgain')} onPress={() => { setErrorMessage(''); setScanned(false); }} />
        </View>
      ) : null}
    </View>
  );
}
