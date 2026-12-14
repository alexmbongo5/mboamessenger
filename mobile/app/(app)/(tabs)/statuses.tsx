import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Text, View } from 'react-native';
import { Redirect, type ErrorBoundaryProps } from 'expo-router';
import { StoriesScreen } from '../../../src/components/StoriesScreen';
import { Button } from '../../../src/components/Button';
import { useTheme } from '../../../src/theme/ThemeProvider';
import { useSyncStore } from '../../../src/store/sync';
import { refreshStoriesNow } from '../../../src/data/syncService';
import { isSessionTerminated, useSessionLifecycleStore } from '../../../src/store/sessionLifecycle';

type BoundaryProps = {
  children: ReactNode;
  resetKey: string | null;
  renderFallback: (error: Error, retry: () => void) => ReactNode;
};

type BoundaryState = {
  error: Error | null;
};

class StoriesErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (isSessionTerminated()) return;
    console.error('Erreur isolée dans l’onglet Statuts.', error, info.componentStack);
  }

  componentDidUpdate(previousProps: BoundaryProps): void {
    if (this.state.error && previousProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private retry = (): void => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    if (isSessionTerminated()) return null;
    if (this.state.error) {
      return this.props.renderFallback(this.state.error, this.retry);
    }
    return this.props.children;
  }
}

function StoriesRouteContent() {
  const { colors } = useTheme();
  const resetKey = useSyncStore((state) => state.lastSyncedAt);
  return (
    <StoriesErrorBoundary
      resetKey={resetKey}
      renderFallback={(error, retry) => (
        <View style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: colors.background }}>
          <Text style={{ color: colors.text, fontSize: 20, fontFamily: 'Inter_600SemiBold', marginBottom: 8 }}>
            Les Statuts sont momentanément indisponibles
          </Text>
          <Text style={{ color: colors.mutedText, marginBottom: 20 }}>
            Tes autres conversations restent disponibles. Réessaie d’ouvrir cette zone.
          </Text>
          {typeof __DEV__ !== 'undefined' && __DEV__ ? (
            <Text selectable style={{ color: colors.mutedText, marginBottom: 16 }}>{error.message}</Text>
          ) : null}
          <Button
            label="Réessayer"
            onPress={() => {
              retry();
              void refreshStoriesNow().catch((refreshError: unknown) => {
                if (typeof __DEV__ !== 'undefined' && __DEV__) {
                  console.warn('[stories-sync] Local retry failed.', refreshError);
                }
              });
            }}
          />
        </View>
      )}
    >
      <StoriesScreen />
    </StoriesErrorBoundary>
  );
}

export default function StatusesRoute() {
  return <StoriesRouteContent />;
}

export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  const { colors } = useTheme();
  const sessionEnded = useSessionLifecycleStore((state) => state.sessionEnded);
  if (sessionEnded) return <Redirect href="/(auth)/login" />;
  return (
    <View style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: colors.background }}>
      <Text style={{ color: colors.text, fontSize: 20, fontFamily: 'Inter_600SemiBold', marginBottom: 8 }}>
        Les Statuts sont momentanément indisponibles
      </Text>
      <Text style={{ color: colors.mutedText, marginBottom: 20 }}>
        Cette erreur est limitée à la zone des stories.
      </Text>
      {typeof __DEV__ !== 'undefined' && __DEV__ ? (
        <Text selectable style={{ color: colors.mutedText, marginBottom: 16 }}>{error.message}</Text>
      ) : null}
      <Button label="Réessayer" onPress={retry} />
    </View>
  );
}
