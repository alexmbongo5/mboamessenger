import { Tabs } from 'expo-router';
import { StyleSheet, View } from 'react-native';
import { useTheme } from '../../../src/theme/ThemeProvider';
import { AppIcon } from '../../../src/components/AppIcon';
import { useTranslation } from 'react-i18next';

export default function TabLayout() {
  const { t } = useTranslation('common');
  const { colors } = useTheme();
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.primary,
        tabBarInactiveTintColor: colors.mutedText,
        tabBarBackground: () => (
          <View
            style={[
              StyleSheet.absoluteFill,
              { backgroundColor: colors.surface, borderTopColor: colors.border, borderTopWidth: 1 },
            ]}
          />
        ),
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: t('tabs.chats'),
          tabBarAccessibilityLabel: t('tabs.chats'),
          tabBarIcon: ({ color, focused }) => (
            <AppIcon name={focused ? 'chatsFilled' : 'chats'} color={typeof color === 'string' ? color : colors.primary} size={24} />
          ),
        }}
      />
      <Tabs.Screen
        name="statuses"
        options={{
          title: t('tabs.stories'),
          tabBarAccessibilityLabel: t('tabs.stories'),
          tabBarIcon: ({ color, focused }) => (
            <AppIcon name={focused ? 'statusFilled' : 'status'} color={typeof color === 'string' ? color : colors.primary} size={24} />
          ),
        }}
      />
      <Tabs.Screen
        name="posts"
        options={{
          title: t('tabs.posts'),
          tabBarAccessibilityLabel: t('tabs.posts'),
          tabBarIcon: ({ color, focused }) => (
            <AppIcon name={focused ? 'photoFilled' : 'photo'} color={typeof color === 'string' ? color : colors.primary} size={24} />
          ),
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          title: t('tabs.profile'),
          tabBarAccessibilityLabel: t('tabs.profile'),
          tabBarIcon: ({ color, focused }) => (
            <AppIcon name={focused ? 'profileFilled' : 'profile'} color={typeof color === 'string' ? color : colors.primary} size={24} />
          ),
        }}
      />
    </Tabs>
  );
}
