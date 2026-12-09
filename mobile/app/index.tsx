import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Image } from 'react-native';
import Animated, { FadeIn, FadeOut } from 'react-native-reanimated';
import { TERMS_VERSION } from '../src/config/legal';
import { readLegalAcceptance } from '../src/legal/termsAcceptance';
import { useAuthStore } from '../src/store/auth';

export default function IndexRoute() {
  const router = useRouter();
  const hydrated = useAuthStore((state) => state.hydrated);
  const accessToken = useAuthStore((state) => state.accessToken);
  const [leaving, setLeaving] = useState(false);
  const [legalCheckDone, setLegalCheckDone] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);

  useEffect(() => {
    if (!hydrated) return;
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

  useEffect(() => {
    if (!hydrated || !legalCheckDone) return undefined;
    const timer = setTimeout(() => setLeaving(true), 450);
    return () => clearTimeout(timer);
  }, [hydrated, legalCheckDone]);

  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(
      () => router.replace(
        !termsAccepted
          ? './welcome'
          : accessToken
            ? '/(app)/(tabs)'
            : '/(auth)/login',
      ),
      250,
    );
    return () => clearTimeout(timer);
  }, [accessToken, leaving, router, termsAccepted]);

  return (
    <Animated.View
      entering={FadeIn.duration(250)}
      exiting={FadeOut.duration(250)}
      style={{
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: '#FFFFFF',
      }}
    >
      <Image
        source={require('../assets/mboa-logo.png')}
        resizeMode="contain"
        style={{ width: 220, height: 220 }}
        accessibilityLabel="Logo mboa Messenger"
      />
    </Animated.View>
  );
}
