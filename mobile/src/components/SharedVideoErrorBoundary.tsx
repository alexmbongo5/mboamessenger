import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Image } from 'expo-image';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { reportUnexpectedClientError } from '../api/client';
import { isSessionTerminated } from '../store/sessionLifecycle';

type Props = {
  children: ReactNode;
  posterUri?: string | null;
  aspectRatio?: number;
  contentFit: 'contain' | 'cover';
  style?: StyleProp<ViewStyle>;
  onError?: () => void;
  onRetry?: () => void;
};

type State = {
  error: Error | null;
};

export class SharedVideoErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (isSessionTerminated()) return;
    reportUnexpectedClientError(error, 'shared-video-error-boundary', {
      componentStack: info.componentStack,
    });
    try {
      this.props.onError?.();
    } catch (callbackError) {
      reportUnexpectedClientError(callbackError, 'shared-video-boundary-error-callback');
    }
  }

  private retry = (): void => {
    try {
      this.props.onRetry?.();
    } catch (error) {
      reportUnexpectedClientError(error, 'shared-video-retry');
    }
    this.setState({ error: null });
  };

  render(): ReactNode {
    if (isSessionTerminated()) return null;
    if (!this.state.error) return this.props.children;
    const { aspectRatio, contentFit, posterUri, style } = this.props;

    return (
      <View style={[{
        width: '100%',
        ...(aspectRatio ? { aspectRatio } : {}),
        overflow: 'hidden',
        backgroundColor: '#10251A',
      }, style]}>
        {posterUri ? (
          <Image
            accessible={false}
            source={{ uri: posterUri }}
            contentFit={contentFit}
            style={StyleSheet.absoluteFill}
          />
        ) : null}
        <View
          accessibilityRole="alert"
          style={[StyleSheet.absoluteFill, {
            alignItems: 'center',
            justifyContent: 'center',
            gap: 8,
            backgroundColor: '#00000066',
          }]}
        >
          <Text style={{ color: '#FFFFFF', textAlign: 'center' }}>Vidéo indisponible.</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Réessayer la vidéo"
            onPress={this.retry}
            style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 }}
          >
            <Text style={{ color: '#FFFFFF', textDecorationLine: 'underline' }}>Réessayer</Text>
          </Pressable>
        </View>
      </View>
    );
  }
}
