import { useState, type ReactNode, type RefObject } from 'react';
import { Text, TextInput, View, type TextInputProps } from 'react-native';
import Animated, { LinearTransition } from 'react-native-reanimated';
import { animation, radii, spacing, typography } from '../theme/tokens';
import { useTheme } from '../theme/ThemeProvider';

type InputProps = TextInputProps & {
  label: string;
  error?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  inputRef?: RefObject<TextInput | null>;
};

export function Input({
  label,
  error,
  leading,
  trailing,
  inputRef,
  style,
  placeholder,
  ...props
}: InputProps) {
  const { colors } = useTheme();
  const [focused, setFocused] = useState(false);
  const floating = focused || Boolean(props.value) || Boolean(props.defaultValue);

  return (
    <View style={{ gap: spacing.xs }}>
      <View
        style={{
          minHeight: 56,
          flexDirection: 'row',
          alignItems: 'center',
          borderWidth: 1,
          borderColor: error ? colors.danger : focused ? colors.primary : colors.border,
          borderRadius: radii.md,
          backgroundColor: colors.surface,
          paddingHorizontal: spacing.lg,
          gap: spacing.md,
        }}
      >
        <Animated.Text
          layout={LinearTransition.duration(animation.fast)}
          accessibilityElementsHidden
          style={{
            position: 'absolute',
            zIndex: 1,
            left: leading ? 42 : spacing.lg,
            top: floating ? spacing.xs : 18,
            paddingHorizontal: floating ? spacing.xs : 0,
            color: error ? colors.danger : colors.secondaryText,
            backgroundColor: colors.surface,
            fontFamily: 'Inter_500Medium',
            fontSize: floating ? typography.caption : typography.body,
          }}
        >
          {label}
        </Animated.Text>
        {leading ? (
          <View accessibilityElementsHidden style={{ alignItems: 'center', justifyContent: 'center' }}>
            {leading}
          </View>
        ) : null}
        <TextInput
          {...props}
          ref={inputRef}
          accessibilityLabel={props.accessibilityLabel ?? label}
          onFocus={(event) => {
            setFocused(true);
            props.onFocus?.(event);
          }}
          onBlur={(event) => {
            setFocused(false);
            props.onBlur?.(event);
          }}
          placeholderTextColor={colors.mutedText}
          placeholder={floating ? placeholder : undefined}
          style={[
            {
              flex: 1,
              minHeight: 52,
              paddingTop: floating ? 16 : spacing.sm,
              paddingBottom: spacing.sm,
              color: colors.text,
              fontFamily: 'Inter_400Regular',
              fontSize: typography.body,
            },
            style,
          ]}
        />
        {trailing}
      </View>
      {error ? (
        <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: spacing.xs }}>
          <Text accessibilityElementsHidden style={{ color: colors.danger, fontSize: typography.secondary }}>
            !
          </Text>
          <Text accessibilityRole="alert" style={{ flex: 1, color: colors.danger, fontSize: typography.secondary }}>
            {error}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
