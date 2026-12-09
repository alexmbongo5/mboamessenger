import { Stack } from 'expo-router';
import { SettingsScreen } from '../../src/components/SettingsScreen';

export default function SettingsRoute() {
  return (
    <>
      <Stack.Screen options={{ title: 'Paramètres', headerShown: false }} />
      <SettingsScreen />
    </>
  );
}
