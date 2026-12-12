import { useEffect, useState, type ReactNode } from 'react';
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
  const [webKeyboardInset, setWebKeyboardInset] = useState(0);

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined' || !window.visualViewport) return;
    const viewport = window.visualViewport;
    const updateInset = () => {
      const activeElement = document.activeElement;
      const hasTextInputFocus = activeElement instanceof HTMLInputElement
        || activeElement instanceof HTMLTextAreaElement;
      const visibleBottom = viewport.offsetTop + viewport.height;
      setWebKeyboardInset(hasTextInputFocus ? Math.max(0, window.innerHeight - visibleBottom) : 0);
    };

    updateInset();
    viewport.addEventListener('resize', updateInset);
    viewport.addEventListener('scroll', updateInset);
    window.addEventListener('resize', updateInset);
    document.addEventListener('focusin', updateInset);
    document.addEventListener('focusout', updateInset);
    return () => {
      viewport.removeEventListener('resize', updateInset);
      viewport.removeEventListener('scroll', updateInset);
      window.removeEventListener('resize', updateInset);
      document.removeEventListener('focusin', updateInset);
      document.removeEventListener('focusout', updateInset);
    };
  }, []);

  return (
    <View style={[{ flex: 1, minHeight: 0 }, style, { paddingBottom: webKeyboardInset }]}>
      <View>{header}</View>
      <View style={{ flex: 1, minHeight: 0 }}>{children}</View>
    </View>
  );
}
