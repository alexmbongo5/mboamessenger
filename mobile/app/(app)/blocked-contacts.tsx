import { Stack } from 'expo-router';
import { BlockedContactsScreen } from '../../src/components/BlockedContactsScreen';

export default function BlockedContactsRoute() {
  return (
    <>
      <Stack.Screen options={{ title: 'Contacts bloqués', headerShown: false }} />
      <BlockedContactsScreen />
    </>
  );
}
