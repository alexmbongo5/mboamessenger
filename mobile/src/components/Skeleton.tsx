import { View } from 'react-native';
import { radii, spacing } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

type SkeletonProps = {
  width?: number | `${number}%`;
  height?: number;
  circle?: boolean;
};

export function Skeleton({ width = '100%', height = 16, circle = false }: SkeletonProps) {
  const { colors } = useTheme();
  return (
    <View
      accessibilityLabel="Chargement"
      style={{
        width,
        height,
        borderRadius: circle ? radii.pill : radii.sm,
        backgroundColor: colors.raised,
        marginBottom: spacing.sm,
      }}
    />
  );
}
