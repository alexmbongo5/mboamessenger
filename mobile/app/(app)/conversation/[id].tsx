import { Stack, useLocalSearchParams } from 'expo-router';
import { View } from 'react-native';
import { ConversationPanel } from '../../../src/components/ConversationPanel';
import { useTheme } from '../../../src/theme/ThemeProvider';

export default function ConversationScreen() {
  const { id, focus } = useLocalSearchParams<{ id: string; focus?: string }>();
  const { colors } = useTheme();
  return (
    <View style={{ flex: 1, backgroundColor: colors.background }}>
      <Stack.Screen options={{ title: 'Discussion', headerShown: false }} />
      <ConversationPanel conversationId={id} focusComposer={focus === '1'} />
    </View>
  );
}
