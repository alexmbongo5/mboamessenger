import { useEventListener } from 'expo';
import { setAudioModeAsync } from 'expo-audio';
import { useVideoPlayer, VideoView } from 'expo-video';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { Image } from 'expo-image';
import { AppIcon } from './AppIcon';
import { palette, spacing, typography } from '../theme/tokens';
import { reportUnexpectedClientError } from '../api/client';
import { claimVideoPlayback, releaseVideoPlayback } from './videoPlaybackCoordinator';
import { SharedVideoErrorBoundary } from './SharedVideoErrorBoundary';

export type SharedVideoProps = {
  uri: string;
  posterUri?: string | null;
  active: boolean;
  preloadMetadata?: boolean;
  autoPlay?: boolean;
  paused?: boolean;
  muted?: boolean;
  playbackBehavior?: 'standard' | 'story' | 'post';
  loop?: boolean;
  controls?: boolean;
  contentFit?: 'contain' | 'cover';
  aspectRatio?: number;
  durationFallbackSeconds?: number;
  style?: StyleProp<ViewStyle>;
  onDurationChange?: (duration: number) => void;
  onProgressChange?: (progress: number) => void;
  onPlaybackStateChange?: (ready: boolean, playing: boolean) => void;
  onPlaybackEnd?: () => void;
  onPlaybackError?: () => void;
  onFirstFrameRender?: () => void;
  onRetry?: () => void;
};

export function SharedVideo(props: SharedVideoProps) {
  return (
    <SharedVideoErrorBoundary
      posterUri={props.posterUri}
      aspectRatio={props.aspectRatio}
      contentFit={props.contentFit ?? 'contain'}
      style={props.style}
      onError={props.onPlaybackError}
      onRetry={props.onRetry}
    >
      <SharedVideoContent {...props} />
    </SharedVideoErrorBoundary>
  );
}

function SharedVideoContent({
  uri,
  posterUri,
  active,
  preloadMetadata = false,
  autoPlay = false,
  paused = false,
  muted = false,
  playbackBehavior = 'standard',
  loop = false,
  controls = false,
  contentFit = 'contain',
  aspectRatio,
  durationFallbackSeconds,
  style,
  onDurationChange,
  onProgressChange,
  onPlaybackStateChange,
  onPlaybackEnd,
  onPlaybackError,
  onFirstFrameRender,
  onRetry,
}: SharedVideoProps) {
  const [ready, setReady] = useState(false);
  const [frameRendered, setFrameRendered] = useState(false);
  const [failed, setFailed] = useState(false);
  const [requested, setRequested] = useState(false);
  const [postSoundEnabled, setPostSoundEnabled] = useState(false);
  const [postPaused, setPostPaused] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const currentSource = useRef<string | null>(null);
  const playbackOwner = useRef(Symbol('shared-video')).current;
  const hasPlayedRef = useRef(false);
  const previousActive = useRef(active);
  const errorCallback = useRef(onPlaybackError);
  errorCallback.current = onPlaybackError;
  const effectiveMuted = playbackBehavior === 'post' ? !postSoundEnabled : muted;
  const effectivePaused = playbackBehavior === 'post' ? postPaused : paused;
  const shouldLoad = active || preloadMetadata || requested;
  const shouldPlay = requested || active && autoPlay && !effectivePaused;
  const reportPlayerError = (error: unknown, operation: string, markFailed = true) => {
    reportUnexpectedClientError(error, `shared-video-${operation}`);
    if (markFailed) {
      setFailed(true);
      setReady(false);
      try {
        errorCallback.current?.();
      } catch (callbackError) {
        reportUnexpectedClientError(callbackError, 'shared-video-error-callback');
      }
    }
  };
  const pauseSafely = (operation: string, markFailed = true) => {
    try {
      player.pause();
    } catch (error) {
      reportPlayerError(error, operation, markFailed);
    }
  };
  const player = useVideoPlayer(null, (instance) => {
    instance.muted = effectiveMuted;
    instance.loop = loop;
    instance.bufferOptions = { preferredForwardBufferDuration: 2 };
  });

  useEventListener(player, 'sourceLoad', (event) => {
    if (Number.isFinite(event.duration) && event.duration > 0) {
      try {
        onDurationChange?.(event.duration);
      } catch (error) {
        reportUnexpectedClientError(error, 'shared-video-duration-callback');
      }
    }
  });
  useEventListener(player, 'timeUpdate', ({ currentTime }) => {
    try {
      const duration = player.duration > 0 ? player.duration : durationFallbackSeconds;
      if (duration && Number.isFinite(duration) && duration > 0) {
        onProgressChange?.(Math.min(1, currentTime / duration));
      }
    } catch (error) {
      reportUnexpectedClientError(error, 'shared-video-progress-callback');
    }
  });
  useEventListener(player, 'playToEnd', () => {
    try {
      if (active && hasPlayedRef.current && !loop) {
        hasPlayedRef.current = false;
        onPlaybackEnd?.();
      }
    } catch (error) {
      reportUnexpectedClientError(error, 'shared-video-end-callback');
    }
  });
  useEventListener(player, 'statusChange', ({ status }) => {
    if (status === 'error') {
      setFailed(true);
      setReady(false);
      hasPlayedRef.current = false;
      pauseSafely('status-error-pause', false);
      try {
        onPlaybackStateChange?.(false, false);
        errorCallback.current?.();
      } catch (error) {
        reportUnexpectedClientError(error, 'shared-video-error-callback');
      }
    } else {
      setFailed(false);
      setReady(status === 'readyToPlay');
      try {
        onPlaybackStateChange?.(status === 'readyToPlay', player.playing);
      } catch (error) {
        reportUnexpectedClientError(error, 'shared-video-state-callback');
      }
    }
  });
  useEventListener(player, 'playingChange', ({ isPlaying }) => {
    if (isPlaying) hasPlayedRef.current = true;
    try {
      onPlaybackStateChange?.(player.status === 'readyToPlay', isPlaying);
    } catch (error) {
      reportUnexpectedClientError(error, 'shared-video-state-callback');
    }
  });

  useLayoutEffect(() => {
    setReady(false);
    setFrameRendered(false);
    setFailed(false);
  }, [shouldLoad, uri]);

  useEffect(() => {
    if (previousActive.current && !active) {
      setRequested(false);
      if (playbackBehavior === 'post') {
        setPostSoundEnabled(false);
        setPostPaused(false);
      }
    }
    previousActive.current = active;
  }, [active, playbackBehavior]);

  useEffect(() => {
    if (!active || effectiveMuted || Platform.OS === 'web') return;
    void setAudioModeAsync({
      allowsRecording: false,
      playsInSilentMode: true,
      interruptionMode: 'doNotMix',
    }).catch((error: unknown) => {
      reportUnexpectedClientError(error, 'shared-video-audio-mode');
    });
  }, [active, effectiveMuted]);

  useEffect(() => {
    let cancelled = false;
    const nextSource = shouldLoad ? uri : null;
    if (currentSource.current === nextSource) return;
    currentSource.current = nextSource;
    hasPlayedRef.current = false;
    setReady(false);
    setFailed(false);
    if (!nextSource) {
      releaseVideoPlayback(playbackOwner);
      pauseSafely('source-unload-pause', false);
      try {
        void player.replaceAsync(null).catch((error: unknown) => {
          if (!cancelled) reportPlayerError(error, 'source-unload', false);
        });
      } catch (error) {
        reportPlayerError(error, 'source-unload', false);
      }
      return () => {
        cancelled = true;
      };
    }
    try {
      void player.replaceAsync(nextSource).then(() => {
        if (!cancelled) {
          try {
            setReady(player.status === 'readyToPlay');
          } catch (error) {
            reportPlayerError(error, 'status-read');
          }
        }
      }).catch((error: unknown) => {
        if (!cancelled) reportPlayerError(error, 'source-load');
      });
    } catch (error) {
      reportPlayerError(error, 'source-load');
    }
    return () => {
      cancelled = true;
    };
  }, [attempt, playbackOwner, player, shouldLoad, uri]);

  useEffect(() => {
    try {
      player.muted = effectiveMuted;
      player.loop = loop;
    } catch (error) {
      reportPlayerError(error, 'configure');
      releaseVideoPlayback(playbackOwner);
      pauseSafely('configure-pause', false);
      return;
    }
    if (shouldPlay && shouldLoad && ready && !failed) {
      claimVideoPlayback(
        playbackOwner,
        () => player.pause(),
        (error) => reportUnexpectedClientError(error, 'shared-video-coordinator-pause'),
      );
      try {
        player.play();
      } catch (error) {
        reportPlayerError(error, 'play');
      }
    } else {
      releaseVideoPlayback(playbackOwner);
      pauseSafely('inactive-pause');
    }
    return () => {
      releaseVideoPlayback(playbackOwner);
    };
  }, [effectiveMuted, failed, loop, player, playbackOwner, ready, shouldLoad, shouldPlay]);

  const handlePostPress = () => {
    if (!active || failed) return;
    if (!postSoundEnabled) {
      setPostSoundEnabled(true);
      setPostPaused(false);
      void setAudioModeAsync({
        allowsRecording: false,
        playsInSilentMode: true,
        interruptionMode: 'doNotMix',
      }).catch((error: unknown) => {
        reportUnexpectedClientError(error, 'shared-video-audio-mode');
      });
      try {
        player.muted = false;
        if (ready && !player.playing) {
          claimVideoPlayback(
            playbackOwner,
            () => player.pause(),
            (error) => reportUnexpectedClientError(error, 'shared-video-coordinator-pause'),
          );
          player.play();
        }
      } catch (error) {
        reportPlayerError(error, 'post-user-play');
      }
      return;
    }
    const shouldPause = player.playing;
    setPostPaused(shouldPause);
    if (shouldPause) {
      releaseVideoPlayback(playbackOwner);
      pauseSafely('post-user-pause');
    } else if (ready) {
      claimVideoPlayback(
        playbackOwner,
        () => player.pause(),
        (error) => reportUnexpectedClientError(error, 'shared-video-coordinator-pause'),
      );
      try {
        player.play();
      } catch (error) {
        reportPlayerError(error, 'post-user-resume');
      }
    }
  };

  const togglePostSound = () => {
    const nextEnabled = !postSoundEnabled;
    setPostSoundEnabled(nextEnabled);
    try {
      player.muted = !nextEnabled;
    } catch (error) {
      reportPlayerError(error, 'post-toggle-mute');
    }
    if (nextEnabled) {
      void setAudioModeAsync({
        allowsRecording: false,
        playsInSilentMode: true,
        interruptionMode: 'doNotMix',
      }).catch((error: unknown) => {
        reportUnexpectedClientError(error, 'shared-video-audio-mode');
      });
    }
  };

  const videoStyle = [StyleSheet.absoluteFill, { opacity: frameRendered && !failed ? 1 : 0 }];
  return (
    <View style={[{ width: '100%', ...(aspectRatio ? { aspectRatio } : {}), overflow: 'hidden', backgroundColor: palette.forestDark }, style]}>
      {posterUri ? (
        <Image
          accessible={false}
          source={{ uri: posterUri }}
          contentFit={contentFit}
          style={[StyleSheet.absoluteFill, { opacity: frameRendered && !failed ? 0 : 1 }]}
        />
      ) : (
        <View style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
          <Text style={{ color: '#FFFFFF99', fontSize: typography.caption }}>Aperçu vidéo</Text>
        </View>
      )}
      {shouldLoad && !failed ? (
        <VideoView
          player={player}
          nativeControls={controls}
          contentFit={contentFit}
          playsInline
          surfaceType={Platform.OS === 'android' ? 'textureView' : undefined}
          style={videoStyle}
          onFirstFrameRender={() => {
            setReady(true);
            setFrameRendered(true);
            setFailed(false);
            try {
              onFirstFrameRender?.();
            } catch (error) {
              reportUnexpectedClientError(error, 'shared-video-first-frame-callback');
            }
          }}
        />
      ) : null}
      {playbackBehavior === 'post' && !failed ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={postSoundEnabled ? (postPaused ? 'Reprendre la vidéo' : 'Mettre la vidéo en pause') : 'Lire la vidéo avec le son'}
            onPress={handlePostPress}
            style={[StyleSheet.absoluteFill, { zIndex: 1 }]}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={postSoundEnabled ? 'Couper le son de la vidéo' : 'Activer le son de la vidéo'}
            accessibilityState={{ selected: postSoundEnabled }}
            onPress={togglePostSound}
            disabled={!active}
            style={{ position: 'absolute', right: spacing.md, bottom: spacing.md, zIndex: 2, width: 42, height: 42, borderRadius: 21, backgroundColor: '#00000099', alignItems: 'center', justifyContent: 'center' }}
          >
            <AppIcon name={postSoundEnabled ? 'speaker' : 'speakerMuted'} size={20} color="#FFFFFF" />
          </Pressable>
        </>
      ) : null}
      {playbackBehavior === 'standard' && !shouldLoad ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Lire la vidéo"
          onPress={() => setRequested(true)}
          style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}
        >
          <View style={{ width: 52, height: 52, borderRadius: 26, backgroundColor: '#00000099', alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: '#FFFFFF', fontSize: 24 }}>▶</Text>
          </View>
        </Pressable>
      ) : null}
      {shouldLoad && !ready && !failed ? (
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
          <ActivityIndicator color="#FFFFFF" />
        </View>
      ) : null}
      {failed ? (
        <View accessibilityRole="alert" style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center', gap: spacing.sm }]}>
          <Text style={{ color: '#FFFFFF', textAlign: 'center' }}>Impossible de lire cette vidéo.</Text>
          <Pressable accessibilityRole="button" onPress={() => {
            if (onRetry) {
              try {
                onRetry();
              } catch (error) {
                reportUnexpectedClientError(error, 'shared-video-retry-callback');
              }
              return;
            }
            setFailed(false);
            setRequested(true);
            currentSource.current = null;
            setAttempt((value) => value + 1);
          }} style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.md }}>
            <Text style={{ color: '#FFFFFF', textDecorationLine: 'underline' }}>Réessayer</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
