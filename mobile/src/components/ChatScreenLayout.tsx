import type { ReactNode } from 'react';
import { Platform, View, type StyleProp, type ViewStyle } from 'react-native';
import {
  KeyboardStickyView,
  type KeyboardStickyViewProps,
} from 'react-native-keyboard-controller';

type ChatScreenLayoutProps = {
  header: ReactNode;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
};

export function ChatKeyboardStickyView({
  children,
  offset,
  enabled,
  ...props
}: KeyboardStickyViewProps) {
  if (Platform.OS === 'web') {
    return <View {...props}>{children}</View>;
  }

  return (
    <KeyboardStickyView offset={offset} enabled={enabled} {...props}>
      {children}
    </KeyboardStickyView>
  );
}

export function ChatScreenLayout({ header, children, style }: ChatScreenLayoutProps) {
  return (
    <View style={[{ flex: 1, minHeight: 0 }, style]}>
      <View>{header}</View>
      <View style={{ flex: 1, minHeight: 0 }}>{children}</View>
    </View>
  );
}
