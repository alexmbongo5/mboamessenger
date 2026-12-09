import { Stack } from 'expo-router';
import { AdministrationScreen } from '../../src/components/AdministrationScreen';

export default function AdministrationRoute() {
  return (
    <>
      <Stack.Screen options={{ title: 'Administration', headerShown: false }} />
      <AdministrationScreen />
    </>
  );
}
