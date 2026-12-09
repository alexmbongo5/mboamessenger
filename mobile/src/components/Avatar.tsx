import { Image } from 'expo-image';
import { useEffect, useState } from 'react';
import { Text, View, type ImageSourcePropType } from 'react-native';
import { radii, spacing, typography } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

type AvatarProps = {
  name: string;
  initials: string;
  size?: number;
  source?: ImageSourcePropType;
  online?: boolean;
};

export function Avatar({ name, initials, size = 48, source, online }: AvatarProps) {
  const { colors } = useTheme();
  const sourceKey = source === undefined ? null : JSON.stringify(source);
  const [failedSourceKey, setFailedSourceKey] = useState<string | null>(null);

  useEffect(() => {
    setFailedSourceKey(null);
  }, [sourceKey]);

  return (
    <View
      accessible
      accessibilityLabel={`${name}${online ? ', en ligne' : ''}`}
      style={{ width: size, height: size }}
    >
      {source && sourceKey !== failedSourceKey ? (
        <Image
          source={source}
          cachePolicy="disk"
          contentFit="cover"
          transition={120}
          accessibilityIgnoresInvertColors
          style={{ width: size, height: size, borderRadius: radii.pill }}
          onError={() => {
            console.warn('Impossible de charger la photo de profil.');
            setFailedSourceKey(sourceKey);
          }}
        />
      ) : (
        <View
          style={{
            width: size,
            height: size,
            borderRadius: radii.pill,
            backgroundColor: colors.primarySoft,
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Text
            style={{
              color: colors.secondaryText,
              fontFamily: 'Inter_600SemiBold',
              fontSize: size * 0.32,
            }}
          >
            {initials}
          </Text>
        </View>
      )}
      {online ? (
        <View
          style={{
            position: 'absolute',
            right: 0,
            bottom: 0,
            width: Math.max(12, size * 0.25),
            height: Math.max(12, size * 0.25),
            borderRadius: radii.pill,
            borderWidth: 2,
            borderColor: colors.surface,
            backgroundColor: colors.primary,
          }}
        />
      ) : null}
    </View>
  );
}
