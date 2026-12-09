import { Stack } from 'expo-router';
import { NewConversationScreen } from '../../src/components/NewConversationScreen';

export default function NewChatRoute() {
  return (
    <>
      <Stack.Screen options={{ title: 'Nouvelle discussion', headerShown: false }} />
      <NewConversationScreen />
    </>
  );
}
