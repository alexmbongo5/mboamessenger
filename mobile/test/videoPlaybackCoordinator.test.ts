import { describe, expect, it, vi } from 'vitest';
import { claimVideoPlayback, releaseVideoPlayback } from '../src/components/videoPlaybackCoordinator';

describe('shared video playback coordination', () => {
  it('pauses the previous player and ignores stale releases', () => {
    const pauseFirst = vi.fn();
    const pauseSecond = vi.fn();
    const pauseThird = vi.fn();
    const first = Symbol('first');
    const second = Symbol('second');
    const third = Symbol('third');

    claimVideoPlayback(first, pauseFirst);
    claimVideoPlayback(second, pauseSecond);
    releaseVideoPlayback(first);
    claimVideoPlayback(third, pauseThird);

    expect(pauseFirst).toHaveBeenCalledOnce();
    expect(pauseSecond).toHaveBeenCalledOnce();
  });

  it('keeps new playback active when a released previous player throws on pause', () => {
    const releasedPlayerError = new Error('Cannot use shared object that was already released');
    const pauseReleased = vi.fn(() => {
      throw releasedPlayerError;
    });
    const pauseCurrent = vi.fn();
    const reportPauseError = vi.fn();
    const releasedOwner = Symbol('released');
    const currentOwner = Symbol('current');
    const nextOwner = Symbol('next');

    claimVideoPlayback(releasedOwner, pauseReleased, reportPauseError);
    expect(() => claimVideoPlayback(currentOwner, pauseCurrent, vi.fn())).not.toThrow();
    expect(reportPauseError).toHaveBeenCalledWith(releasedPlayerError);
    expect(() => claimVideoPlayback(nextOwner, vi.fn(), vi.fn())).not.toThrow();
    expect(pauseCurrent).toHaveBeenCalledOnce();
  });
});
