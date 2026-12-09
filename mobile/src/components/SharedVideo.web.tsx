import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import type { SharedVideoProps } from './SharedVideo';
import { AppIcon } from './AppIcon';
import { claimVideoPlayback, releaseVideoPlayback } from './videoPlaybackCoordinator';
import { SharedVideoErrorBoundary } from './SharedVideoErrorBoundary';
import { reportUnexpectedClientError } from '../api/client';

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
  const videoRef = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState(false);
  const [frameRendered, setFrameRendered] = useState(false);
  const [failed, setFailed] = useState(false);
  const [requested, setRequested] = useState(false);
  const [postSoundEnabled, setPostSoundEnabled] = useState(false);
  const [postPaused, setPostPaused] = useState(false);
  const playbackOwner = useRef(Symbol('shared-video')).current;
  const previousActive = useRef(active);
  const playbackErrorCallback = useRef(onPlaybackError);
  playbackErrorCallback.current = onPlaybackError;
  const shouldLoad = active || preloadMetadata || requested;
  const effectiveMuted = playbackBehavior === 'post' ? !postSoundEnabled : muted;
  const effectivePaused = playbackBehavior === 'post' ? postPaused : paused;
  const shouldPlay = requested || active && autoPlay && !effectivePaused;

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
    const video = videoRef.current;
    if (!video) return;
    if (shouldPlay) {
      claimVideoPlayback(playbackOwner, () => video.pause(), (error) => {
        reportUnexpectedClientError(error, 'shared-video-coordinator-pause');
      });
      void video.play().catch((error: unknown) => {
        reportUnexpectedClientError(error, 'shared-video-web-play');
        setFailed(true);
        setReady(false);
        try {
          playbackErrorCallback.current?.();
        } catch (callbackError) {
          reportUnexpectedClientError(callbackError, 'shared-video-error-callback');
        }
      });
    } else {
      releaseVideoPlayback(playbackOwner);
      try {
        video.pause();
      } catch (error) {
        reportUnexpectedClientError(error, 'shared-video-web-pause');
      }
    }
  }, [playbackOwner, shouldPlay, uri]);

  useEffect(() => () => {
    const video = videoRef.current;
    releaseVideoPlayback(playbackOwner);
    try {
      video?.pause();
    } catch (error) {
      reportUnexpectedClientError(error, 'shared-video-web-cleanup-pause');
    }
  }, [playbackOwner]);

  const handlePostPress = () => {
    if (!active || failed) return;
    const video = videoRef.current;
    if (!postSoundEnabled) {
      setPostSoundEnabled(true);
      setPostPaused(false);
      if (video) {
        video.muted = false;
        if (video.paused) {
          claimVideoPlayback(playbackOwner, () => video.pause(), (error) => {
            reportUnexpectedClientError(error, 'shared-video-coordinator-pause');
          });
          void video.play().catch((error: unknown) => {
            reportUnexpectedClientError(error, 'shared-video-web-user-play');
            setFailed(true);
            setReady(false);
            try {
              playbackErrorCallback.current?.();
            } catch (callbackError) {
              reportUnexpectedClientError(callbackError, 'shared-video-error-callback');
            }
          });
        }
      }
      return;
    }
    if (video?.paused) {
      setPostPaused(false);
      if (video) {
        claimVideoPlayback(playbackOwner, () => video.pause(), (error) => {
          reportUnexpectedClientError(error, 'shared-video-coordinator-pause');
        });
        void video.play().catch((error: unknown) => {
          reportUnexpectedClientError(error, 'shared-video-web-user-play');
          setFailed(true);
          setReady(false);
          try {
            playbackErrorCallback.current?.();
          } catch (callbackError) {
            reportUnexpectedClientError(callbackError, 'shared-video-error-callback');
          }
        });
      }
    } else {
      setPostPaused(true);
      releaseVideoPlayback(playbackOwner);
      try {
        video?.pause();
      } catch (error) {
        reportUnexpectedClientError(error, 'shared-video-web-pause');
      }
    }
  };

  const togglePostSound = () => {
    const nextEnabled = !postSoundEnabled;
    setPostSoundEnabled(nextEnabled);
    if (videoRef.current) videoRef.current.muted = !nextEnabled;
  };

  return (
    <View style={[{ width: '100%', ...(aspectRatio ? { aspectRatio } : {}), overflow: 'hidden', backgroundColor: '#10251A' }, style as StyleProp<ViewStyle>]}>
      {posterUri ? (
        <img
          aria-hidden="true"
          src={posterUri}
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            objectFit: contentFit,
            opacity: frameRendered && !failed ? 0 : 1,
          }}
        />
      ) : (
        <View style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
          <Text style={{ color: '#FFFFFF99' }}>Aperçu vidéo</Text>
        </View>
      )}
      <video
        ref={videoRef}
        src={shouldLoad ? uri : undefined}
        poster={posterUri ?? undefined}
        preload="metadata"
        playsInline
        muted={effectiveMuted}
        loop={loop}
        controls={controls}
        onLoadedMetadata={() => {
          const duration = videoRef.current?.duration;
          if (duration && Number.isFinite(duration)) {
            try {
              onDurationChange?.(duration);
            } catch (error) {
              reportUnexpectedClientError(error, 'shared-video-duration-callback');
            }
          }
        }}
        onTimeUpdate={() => {
          const video = videoRef.current;
          try {
            const duration = video && video.duration > 0 ? video.duration : durationFallbackSeconds;
            if (video && duration && Number.isFinite(duration) && duration > 0) {
              onProgressChange?.(Math.min(1, video.currentTime / duration));
            }
          } catch (error) {
            reportUnexpectedClientError(error, 'shared-video-progress-callback');
          }
        }}
        onEnded={() => {
          try {
            if (active && !loop && videoRef.current?.ended) onPlaybackEnd?.();
          } catch (error) {
            reportUnexpectedClientError(error, 'shared-video-end-callback');
          }
        }}
        onError={() => {
          setFailed(true);
          setReady(false);
          try {
            onPlaybackStateChange?.(false, false);
            onPlaybackError?.();
          } catch (error) {
            reportUnexpectedClientError(error, 'shared-video-error-callback');
          }
        }}
        onPlaying={() => {
          setReady(true);
          setFrameRendered(true);
          setFailed(false);
          try {
            onPlaybackStateChange?.(true, true);
            onFirstFrameRender?.();
          } catch (error) {
            reportUnexpectedClientError(error, 'shared-video-first-frame-callback');
          }
        }}
        onCanPlay={() => {
          setReady(true);
          try {
            onPlaybackStateChange?.(true, !videoRef.current?.paused);
          } catch (error) {
            reportUnexpectedClientError(error, 'shared-video-state-callback');
          }
        }}
        onWaiting={() => {
          setReady(false);
          try {
            onPlaybackStateChange?.(false, false);
          } catch (error) {
            reportUnexpectedClientError(error, 'shared-video-state-callback');
          }
        }}
        onPause={() => {
          try {
            onPlaybackStateChange?.(ready, false);
          } catch (error) {
            reportUnexpectedClientError(error, 'shared-video-state-callback');
          }
        }}
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          objectFit: contentFit,
          opacity: frameRendered && !failed ? 1 : 0,
        }}
      />
      {playbackBehavior === 'standard' && !shouldPlay && !controls ? (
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
      {shouldLoad && active && !ready && !failed ? (
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}>
          <ActivityIndicator color="#FFFFFF" />
        </View>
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
            style={{ position: 'absolute', right: 12, bottom: 12, zIndex: 2, width: 42, height: 42, borderRadius: 21, backgroundColor: '#00000099', alignItems: 'center', justifyContent: 'center' }}
          >
            <AppIcon name={postSoundEnabled ? 'speaker' : 'speakerMuted'} size={20} color="#FFFFFF" />
          </Pressable>
        </>
      ) : null}
      {failed ? (
        <View accessibilityRole="alert" style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center', gap: 8 }]}>
          <Text style={{ color: '#FFFFFF' }}>Impossible de lire cette vidéo.</Text>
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
            try {
              if (videoRef.current) {
                videoRef.current.currentTime = 0;
                void videoRef.current.play().catch((error: unknown) => {
                  reportUnexpectedClientError(error, 'shared-video-web-retry');
                });
              }
            } catch (error) {
              reportUnexpectedClientError(error, 'shared-video-web-retry');
            }
          }} style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 }}>
            <Text style={{ color: '#FFFFFF', textDecorationLine: 'underline' }}>Réessayer</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
