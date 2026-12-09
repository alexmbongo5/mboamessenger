import { Stack } from 'expo-router';
import { NewGroupScreen } from '../../src/components/NewGroupScreen';

export default function NewGroupRoute() {
  return (
    <>
      <Stack.Screen options={{ title: 'Nouveau groupe', headerShown: false }} />
      <NewGroupScreen />
    </>
  );
}
