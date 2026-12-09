import { useState } from 'react';
import { Alert, Platform, Pressable, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { useTranslation } from 'react-i18next';
import { radii, shadows, spacing, typography } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

type VerifiedBadgeProps = {
  size?: number;
  style?: StyleProp<ViewStyle>;
};

export function VerifiedBadge({ size = 18, style }: VerifiedBadgeProps) {
  const { t } = useTranslation('common');
  const { colors } = useTheme();
  const [visible, setVisible] = useState(false);
  const label = t('verified.explanation');

  const showExplanation = () => {
    if (Platform.OS === 'web') setVisible((value) => !value);
    else Alert.alert(t('verified.title'), label);
  };

  return (
    <View style={[{ position: 'relative', width: size, height: size, marginLeft: 4, flexShrink: 0 }, style]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={showExplanation}
        style={{ width: size, height: size }}
      >
        <Svg width={size} height={size} viewBox="0 0 24 24">
          <Path
            d="M12 1.5c1.3 0 1.9 2.2 3.1 2.6 1.3.4 3.2-.8 4.2.2s-.2 2.9.2 4.2c.4 1.2 2.6 1.8 2.6 3.1s-2.2 1.9-2.6 3.1c-.4 1.3.8 3.2-.2 4.2s-2.9-.2-4.2.2c-1.2.4-1.8 2.6-3.1 2.6s-1.9-2.2-3.1-2.6c-1.3-.4-3.2.8-4.2-.2s.2-2.9-.2-4.2C4.1 13.9 1.9 13.3 1.9 12s2.2-1.9 2.6-3.1c.4-1.3-.8-3.2.2-4.2s2.9.2 4.2-.2C10.1 3.7 10.7 1.5 12 1.5Z"
            fill="#FCD020"
            stroke="#FCD020"
            strokeWidth={1}
            strokeLinejoin="round"
          />
          <Path
            d="m7.7 12.1 2.8 2.8 5.9-6"
            fill="none"
            stroke="#FFFFFF"
            strokeWidth={2.2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </Svg>
      </Pressable>
      {visible ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setVisible(false)}
          style={{
            position: 'absolute',
            zIndex: 20,
            top: size + spacing.xs,
            left: -spacing.md,
            width: 210,
            padding: spacing.sm,
            borderRadius: radii.sm,
            backgroundColor: colors.surface,
            ...shadows.card,
          }}
        >
          <Text style={{ color: colors.text, fontSize: typography.caption }}>{label}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
