import type { ReactNode } from 'react';
import { Text, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import { VerifiedBadge } from './VerifiedBadge';
import { typography } from '../theme/tokens';

type UsernameProps = {
  name: string;
  isVerified?: boolean;
  children?: ReactNode;
  fontSize?: number;
  numberOfLines?: number;
  textStyle?: StyleProp<TextStyle>;
  style?: StyleProp<ViewStyle>;
};

export function Username({
  name,
  isVerified = false,
  children,
  fontSize = typography.secondary,
  numberOfLines = 1,
  textStyle,
  style,
}: UsernameProps) {
  return (
    <View style={[{ flexDirection: 'row', alignItems: 'center', minWidth: 0 }, style]}>
      <Text numberOfLines={numberOfLines} style={[{ flexShrink: 1, fontSize }, textStyle]}>
        {name}
      </Text>
      {isVerified ? <VerifiedBadge size={fontSize * 1.1} /> : null}
      {children}
    </View>
  );
}
