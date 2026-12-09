import { useEffect, useState } from 'react';
import { Redirect, Stack } from 'expo-router';
import { TERMS_VERSION } from '../../src/config/legal';
import { readLegalAcceptance } from '../../src/legal/termsAcceptance';
import { useAuthStore } from '../../src/store/auth';

export default function AuthLayout() {
  const hydrated = useAuthStore((state) => state.hydrated);
  const [legalCheckDone, setLegalCheckDone] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);

  useEffect(() => {
    if (!hydrated) return undefined;
    let active = true;
    void readLegalAcceptance()
      .then((acceptance) => {
        if (active) setTermsAccepted(acceptance?.termsVersion === TERMS_VERSION);
      })
      .catch((error: unknown) => {
        console.error('Impossible de vérifier l’acceptation des conditions.', error);
        if (active) setTermsAccepted(false);
      })
      .finally(() => {
        if (active) setLegalCheckDone(true);
      });
    return () => {
      active = false;
    };
  }, [hydrated]);

  if (!hydrated || !legalCheckDone) return null;
  if (!termsAccepted) return <Redirect href="../welcome" />;

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        animation: 'fade',
      }}
    />
  );
}
