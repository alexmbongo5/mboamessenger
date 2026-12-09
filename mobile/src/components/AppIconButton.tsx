import { Pressable, Text, type PressableProps, View, type ViewStyle } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { animation, iconSizes } from '../theme/tokens';
import { AppIcon, type AppIconName } from './AppIcon';

type AppIconButtonProps = {
  name: AppIconName;
  label: string;
  onPress: PressableProps['onPress'];
  size?: number;
  color?: string;
  disabled?: boolean;
  containerStyle?: ViewStyle;
  badge?: number | string;
  selected?: boolean;
  onLongPress?: PressableProps['onLongPress'];
  hitSlop?: PressableProps['hitSlop'];
};

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

export function AppIconButton({
  name,
  label,
  onPress,
  size = iconSizes.standard,
  color,
  disabled = false,
  containerStyle,
  badge,
  selected,
  onLongPress,
  hitSlop = 6,
}: AppIconButtonProps) {
  const scale = useSharedValue(1);
  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  return (
    <AnimatedPressable
      accessibilityRole="button"
      accessibilityLabel={badge === undefined ? label : `${label}, ${badge} notifications non lues`}
      accessibilityState={{
        disabled,
        ...(selected === undefined ? {} : { selected }),
      }}
      disabled={disabled}
      hitSlop={hitSlop}
      onLongPress={onLongPress}
      onPressIn={() => {
        scale.value = withTiming(0.9, { duration: animation.fast });
      }}
      onPressOut={() => {
        scale.value = withTiming(1, { duration: animation.fast });
      }}
      onPress={onPress}
      style={[
        {
          width: 44,
          height: 44,
          minWidth: 44,
          minHeight: 44,
          alignItems: 'center',
          justifyContent: 'center',
          opacity: disabled ? 0.5 : 1,
        },
        containerStyle,
        animatedStyle,
      ]}
    >
      <AppIcon
        name={name}
        size={size}
        color={color}
      />
      {badge !== undefined ? (
        <View
          accessibilityLabel={`${badge} notifications non lues`}
          style={{
            position: 'absolute',
            top: 2,
            right: 1,
            minWidth: 17,
            height: 17,
            paddingHorizontal: 4,
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: 10,
            backgroundColor: '#C8372D',
          }}
        >
          <Text style={{ color: '#FFFFFF', fontSize: 10, fontWeight: '700' }}>{badge}</Text>
        </View>
      ) : null}
    </AnimatedPressable>
  );
}
