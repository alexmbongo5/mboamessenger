import { useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AppIcon } from './AppIcon';
import { AppIconButton } from './AppIconButton';
import { Toast } from './Toast';
import { useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/tokens';
import { supportedLanguages, type LanguagePreference } from '../i18n/languages';
import { useLanguageSwitcher } from '../i18n/useLanguageSwitcher';

function LanguageChoice({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 52,
        paddingHorizontal: spacing.md,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        borderRadius: radii.md,
        backgroundColor: pressed ? colors.raised : colors.surface,
        borderWidth: 1,
        borderColor: selected ? colors.primary : colors.border,
      })}
    >
      <Text style={{ flex: 1, color: colors.text, fontSize: typography.body }}>
        {label}
      </Text>
      {selected ? <AppIcon name="checkCircle" size={22} color={colors.primary} /> : null}
    </Pressable>
  );
}

function LanguageChoices({
  preference,
  currentLanguage,
  onSelect,
}: {
  preference: LanguagePreference;
  currentLanguage: string;
  onSelect: (preference: LanguagePreference) => void;
}) {
  const { t } = useTranslation('common');
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  return (
    <ScrollView
      contentContainerStyle={{
        gap: spacing.sm,
        padding: spacing.lg,
        paddingBottom: Math.max(insets.bottom, spacing.lg),
        backgroundColor: colors.surface,
      }}
    >
      <LanguageChoice
        label={t('language.device')}
        selected={preference === 'device'}
        onPress={() => onSelect('device')}
      />
      {supportedLanguages.map((language) => (
        <LanguageChoice
          key={language.code}
          label={language.name}
          selected={preference !== 'device' && language.code === currentLanguage}
          onPress={() => onSelect(language.code)}
        />
      ))}
    </ScrollView>
  );
}

export function LanguageSwitcherButton() {
  const { t } = useTranslation(['common', 'errors']);
  const { colors } = useTheme();
  const { languagePreference, currentLanguage, changeLanguage } = useLanguageSwitcher();
  const [visible, setVisible] = useState(false);
  const [toast, setToast] = useState('');
  const [toastError, setToastError] = useState(false);

  const select = (preference: LanguagePreference) => {
    setVisible(false);
    void changeLanguage(preference).then(() => {
      setToastError(false);
      setToast(t('common:language.changed'));
    }).catch((error: unknown) => {
      console.error('Unable to save the selected app language.', error);
      setToastError(true);
      setToast(t('errors:languageSave'));
    });
  };

  return (
    <>
      <AppIconButton
        name="globe"
        label={t('common:language.title')}
        color={colors.primary}
        onPress={() => setVisible(true)}
      />
      <Modal
        visible={visible}
        transparent
        animationType="slide"
        presentationStyle="overFullScreen"
        onRequestClose={() => setVisible(false)}
      >
        <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: '#00000066' }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('common:actions.close')}
            onPress={() => setVisible(false)}
            style={{ flex: 1 }}
          />
          <View style={{
            borderTopLeftRadius: radii.xl,
            borderTopRightRadius: radii.xl,
            backgroundColor: colors.surface,
          }}>
            <Text style={{
              padding: spacing.lg,
              color: colors.text,
              fontFamily: 'Inter_600SemiBold',
              fontSize: typography.body,
            }}>
              {t('common:language.title')}
            </Text>
            <LanguageChoices
              preference={languagePreference}
              currentLanguage={currentLanguage}
              onSelect={select}
            />
          </View>
        </View>
      </Modal>
      <Toast message={toast} visible={Boolean(toast)} tone={toastError ? 'error' : 'success'} />
    </>
  );
}

export function LanguageSettingsContent() {
  const { t } = useTranslation(['common', 'errors', 'settings']);
  const { colors } = useTheme();
  const { languagePreference, currentLanguage, changeLanguage } = useLanguageSwitcher();
  const [toast, setToast] = useState('');
  const [toastError, setToastError] = useState(false);

  const select = (preference: LanguagePreference) => {
    void changeLanguage(preference).then(() => {
      setToastError(false);
      setToast(t('common:language.changed'));
    }).catch((error: unknown) => {
      console.error('Unable to save the selected app language.', error);
      setToastError(true);
      setToast(t('errors:languageSave'));
    });
  };

  return (
    <View style={{ gap: spacing.sm }}>
      <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
        {t('settings:language.description')}
      </Text>
      <LanguageChoice
        label={t('common:language.device')}
        selected={languagePreference === 'device'}
        onPress={() => select('device')}
      />
      {supportedLanguages.map((language) => (
        <LanguageChoice
          key={language.code}
          label={language.name}
          selected={languagePreference !== 'device' && language.code === currentLanguage}
          onPress={() => select(language.code)}
        />
      ))}
      <Toast message={toast} visible={Boolean(toast)} tone={toastError ? 'error' : 'success'} />
    </View>
  );
}
