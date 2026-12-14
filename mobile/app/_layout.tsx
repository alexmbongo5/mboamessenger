import { useEffect, useRef, useState } from 'react';
import { useFonts } from 'expo-font';
import {
  Inter_400Regular,
} from '@expo-google-fonts/inter/400Regular';
import {
  Inter_500Medium,
} from '@expo-google-fonts/inter/500Medium';
import {
  Inter_600SemiBold,
} from '@expo-google-fonts/inter/600SemiBold';
import {
  Inter_700Bold,
} from '@expo-google-fonts/inter/700Bold';
import { Redirect, Stack, type ErrorBoundaryProps, useRouter } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import * as Linking from 'expo-linking';
import { Image, Platform, Pressable, StatusBar, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { ThemeProvider, useTheme } from '../src/theme/ThemeProvider';
import { palette } from '../src/theme/tokens';
import { applyLanguagePreference } from '../src/i18n';
import { ApiClientError, authApi, reportUnexpectedClientError } from '../src/api/client';
import { COOKIE_SESSION_ACCESS_TOKEN, useAuthStore } from '../src/store/auth';
import { parseSharedAccountUrl, parseSharedPostUrl } from '../src/share/accountLinks';
import { AccountDeletionToast } from '../src/components/AccountDeletionToast';
import { NetworkStatusBanner } from '../src/components/NetworkStatusBanner';
import { finishDeletedAccountSession } from '../src/session/accountDeletion';
import { useSessionLifecycleStore } from '../src/store/sessionLifecycle';
import { getPendingAccountLink, savePendingAccountLink } from '../src/share/pendingAccountLink';
import { getPendingPostLink, savePendingPostLink } from '../src/share/pendingPostLink';
import '../src/notifications/backgroundDeliveryTask';

export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  const sessionEnded = useSessionLifecycleStore((state) => state.sessionEnded);

  useEffect(() => {
    if (!sessionEnded) reportUnexpectedClientError(error, 'root-error-boundary');
  }, [error, sessionEnded]);

  if (sessionEnded) return <Redirect href="/(auth)/login" />;
  return (
    <View style={{
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 16,
      padding: 24,
      backgroundColor: palette.forestDark,
    }}>
      <Text accessibilityRole="alert" style={{ color: '#FFFFFF', textAlign: 'center' }}>
        Une erreur inattendue est survenue. Réessaie dans un instant.
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => {
          void retry().catch((retryError: unknown) => {
            reportUnexpectedClientError(retryError, 'root-error-boundary-retry');
          });
        }}
        style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 20 }}
      >
        <Text style={{ color: '#FFFFFF' }}>Réessayer</Text>
      </Pressable>
    </View>
  );
}

if (Platform.OS !== 'web') {
  void SplashScreen.preventAutoHideAsync().catch((error: unknown) => {
    console.warn('Impossible de conserver le splash pendant le chargement.', error);
  });
}

function AppNavigator() {
  const { colors } = useTheme();
  const router = useRouter();
  const hydrated = useAuthStore((state) => state.hydrated);
  const accessToken = useAuthStore((state) => state.accessToken);
  const languagePreference = useAuthStore((state) => state.languagePreference);
  const accountLanguage = useAuthStore((state) => state.user?.language);
  const setSession = useAuthStore((state) => state.setSession);
  const accountDeletedRemotely = useSessionLifecycleStore((state) => state.accountDeletedRemotely);
  const remoteDeletionCleanupStarted = useRef(false);
  const [languageReady, setLanguageReady] = useState(false);
  const [webSessionReady, setWebSessionReady] = useState(Platform.OS !== 'web');
  const lastDeepLinkRef = useRef<{ username: string; receivedAt: number } | null>(null);

  useEffect(() => {
    let active = true;
    const handleUrl = async (url: string) => {
      const postId = parseSharedPostUrl(url);
      if (postId) {
        try {
          const state = useAuthStore.getState();
          if (!state.hydrated || !state.accessToken) {
            await savePendingPostLink(postId);
            if (active && state.hydrated) router.replace('/(auth)/login');
            return;
          }
          router.replace({ pathname: '/p/[id]', params: { id: postId } } as never);
        } catch (error) {
          console.error('Impossible de conserver le lien de publication reçu.', error);
        }
        return;
      }
      const username = parseSharedAccountUrl(url);
      if (!username) return;
      const last = lastDeepLinkRef.current;
      if (last?.username === username && Date.now() - last.receivedAt < 1_500) return;
      lastDeepLinkRef.current = { username, receivedAt: Date.now() };
      try {
        const state = useAuthStore.getState();
        if (!state.hydrated || !state.accessToken) {
          await savePendingAccountLink(username);
          if (active && state.hydrated) router.replace('/(auth)/login');
          return;
        }
        router.replace({ pathname: '/u/[username]', params: { username } });
      } catch (error) {
        console.error('Impossible de conserver le lien de compte reçu.', error);
      }
    };

    const subscription = Linking.addEventListener('url', ({ url }) => {
      void handleUrl(url);
    });
    void Linking.getInitialURL()
      .then((url) => {
        if (url) return handleUrl(url);
      })
      .catch((error: unknown) => {
        console.error('Impossible de lire le lien de démarrage.', error);
      });

    return () => {
      active = false;
      subscription.remove();
    };
  }, [router]);

  useEffect(() => {
    if (!hydrated) return;
    let active = true;
    void getPendingPostLink()
      .then((postId) => {
        if (!active || !postId) return;
        router.replace(accessToken
          ? ({ pathname: '/p/[id]', params: { id: postId } } as never)
          : '/(auth)/login');
      })
      .catch((error: unknown) => {
        console.error('Impossible de reprendre le lien de publication reçu.', error);
      });
    void getPendingAccountLink()
      .then((username) => {
        if (!active || !username) return;
        router.replace(accessToken
          ? { pathname: '/u/[username]', params: { username } }
          : '/(auth)/login');
      })
      .catch((error: unknown) => {
        console.error('Impossible de reprendre le lien de compte reçu.', error);
      });
    return () => { active = false; };
  }, [accessToken, hydrated, router]);

  useEffect(() => {
    if (!hydrated || Platform.OS !== 'web') return;
    let active = true;
    if (useAuthStore.getState().accessToken) {
      setWebSessionReady(true);
      return () => {
        active = false;
      };
    }

    void authApi.restoreWebSession()
      .then((session) => {
        if (active && session.user) {
          setSession(COOKIE_SESSION_ACCESS_TOKEN, session.user);
        }
      })
      .catch((error: unknown) => {
        if (
          error instanceof ApiClientError
          && ['NETWORK_ERROR', 'REQUEST_TIMEOUT', 'REQUEST_ABORTED'].includes(error.code)
        ) {
          console.warn('La session Web n’a pas pu être restaurée hors ligne.');
        } else {
          reportUnexpectedClientError(error, 'web-session-restore');
        }
      })
      .finally(() => {
        if (active) setWebSessionReady(true);
      });

    return () => {
      active = false;
    };
  }, [hydrated, setSession]);

  useEffect(() => {
    if (!hydrated || !webSessionReady) return;
    let active = true;
    void applyLanguagePreference(languagePreference, accountLanguage)
      .then(() => {
        if (active) setLanguageReady(true);
      })
      .catch((error: unknown) => {
        console.error('Impossible de charger la langue de l’application.', error);
        if (active) setLanguageReady(true);
      });
    return () => {
      active = false;
    };
  }, [accountLanguage, hydrated, languagePreference, webSessionReady]);

  useEffect(() => {
    if (!accountDeletedRemotely) {
      remoteDeletionCleanupStarted.current = false;
      return;
    }
    if (remoteDeletionCleanupStarted.current) return;
    remoteDeletionCleanupStarted.current = true;
    void finishDeletedAccountSession().catch((error: unknown) => {
      console.warn('Le nettoyage local après suppression distante a échoué.', error);
    }).finally(() => {
      router.dismissAll();
      router.replace('/(auth)/login');
    });
  }, [accountDeletedRemotely, router]);

  if (!languageReady || !webSessionReady) return null;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: palette.forestDark }} edges={['top']}>
      <StatusBar barStyle="light-content" backgroundColor={palette.forestDark} />
      <Stack
        screenOptions={{
          headerShown: false,
          animation: 'fade',
        }}
      >
        <Stack.Screen name="index" />
        <Stack.Screen name="welcome" />
        <Stack.Screen name="u/[username]" />
        <Stack.Screen name="p/[id]" />
        <Stack.Screen name="(auth)" />
        <Stack.Screen name="(app)" />
      </Stack>
      <NetworkStatusBanner />
      <AccountDeletionToast />
    </SafeAreaView>
  );
}

export default function RootLayout() {
  const [loaded, error] = useFonts({
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
    Inter_700Bold,
  });

  useEffect(() => {
    if (loaded && Platform.OS !== 'web') {
      void SplashScreen.hideAsync().catch((splashError: unknown) => {
        console.warn('Impossible de fermer le splash de démarrage.', splashError);
      });
    }
  }, [loaded]);

  if (error) {
    if (Platform.OS !== 'web') {
      void SplashScreen.hideAsync().catch((splashError: unknown) => {
        console.warn('Impossible de fermer le splash après une erreur de police.', splashError);
      });
    }
    throw error;
  }

  if (!loaded) {
    if (Platform.OS !== 'web') return null;
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFFFFF' }}>
        <Image
          source={require('../assets/mboa-logo.png')}
          resizeMode="contain"
          style={{ width: 220, height: 220 }}
          accessibilityLabel="Logo mboa Messenger"
        />
      </View>
    );
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        <SafeAreaProvider>
          <ThemeProvider>
            <AppNavigator />
          </ThemeProvider>
        </SafeAreaProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}
