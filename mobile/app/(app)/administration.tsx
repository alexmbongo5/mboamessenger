import { Stack, useLocalSearchParams } from 'expo-router';
import { AdministrationScreen } from '../../src/components/AdministrationScreen';

export default function AdministrationRoute() {
  const { reportId } = useLocalSearchParams<{ reportId?: string }>();
  return (
    <>
      <Stack.Screen options={{ title: 'Administration', headerShown: false }} />
      <AdministrationScreen initialReportId={reportId} />
    </>
  );
}
