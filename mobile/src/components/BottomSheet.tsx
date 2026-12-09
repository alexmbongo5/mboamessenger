import { Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { radii, spacing, typography } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

type BottomSheetProps = {
  visible: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  scrollable?: boolean;
  headerLeft?: React.ReactNode;
  closeLabel?: string;
  safeAreaTop?: boolean;
};

export function BottomSheet({
  visible,
  title,
  onClose,
  children,
  scrollable = false,
  headerLeft,
  closeLabel = 'Fermer',
  safeAreaTop = false,
}: BottomSheetProps) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      presentationStyle="overFullScreen"
      onRequestClose={onClose}
    >
      <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: '#00000066' }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={closeLabel}
          onPress={onClose}
          style={{ flex: 1 }}
        />
        <View
          style={{
            ...(scrollable ? { maxHeight: '90%' } : {}),
            padding: spacing.xl,
            paddingTop: safeAreaTop ? Math.max(insets.top, spacing.xl) : spacing.xl,
            paddingBottom: Math.max(insets.bottom, spacing.xl),
            borderTopLeftRadius: radii.xl,
            borderTopRightRadius: radii.xl,
            backgroundColor: colors.surface,
            gap: spacing.lg,
          }}
        >
          <View style={{ alignItems: 'center' }}>
            <View style={{ width: 40, height: 4, borderRadius: radii.pill, backgroundColor: colors.border }} />
          </View>
          {headerLeft ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.md }}>
              {headerLeft}
              <Text
                numberOfLines={1}
                style={{ flex: 1, color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}
              >
                {title}
              </Text>
            </View>
          ) : (
            <Text style={{ color: colors.text, fontFamily: 'Inter_600SemiBold', fontSize: typography.body }}>
              {title}
            </Text>
          )}
          {scrollable ? (
            <ScrollView
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={{ gap: spacing.lg, paddingBottom: spacing.md }}
            >
              {children}
            </ScrollView>
          ) : children}
        </View>
      </View>
    </Modal>
  );
}
