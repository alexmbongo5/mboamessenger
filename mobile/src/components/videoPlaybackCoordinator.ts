type PlaybackPauseErrorHandler = (error: unknown) => void;

let activePlayback: {
  owner: symbol;
  pause: () => void;
  onPauseError: PlaybackPauseErrorHandler;
} | undefined;

export function claimVideoPlayback(
  owner: symbol,
  pause: () => void,
  onPauseError: PlaybackPauseErrorHandler = (error) => {
    console.error('Unable to pause the previous shared video player.', error);
  },
): void {
  const previous = activePlayback;
  activePlayback = { owner, pause, onPauseError };

  if (previous && previous.owner !== owner) {
    try {
      previous.pause();
    } catch (error) {
      try {
        previous.onPauseError(error);
      } catch (reportingError) {
        console.error('Unable to report a shared video pause failure.', reportingError);
      }
    }
  }
}

export function releaseVideoPlayback(owner: symbol): void {
  if (activePlayback?.owner === owner) activePlayback = undefined;
}
