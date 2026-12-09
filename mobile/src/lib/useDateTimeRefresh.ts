import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { getServerNow, subscribeToServerClock } from './dateTime';

export function useDateTimeRefresh(): void {
  const [, setRevision] = useState(0);

  useEffect(() => {
    let active = AppState.currentState !== 'background' && AppState.currentState !== 'inactive';
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const refresh = () => {
      if (disposed || !active) return;
      setRevision((revision) => revision + 1);
      if (timer) clearTimeout(timer);
      const now = getServerNow();
      const date = new Date(now);
      const nextMidnight = new Date(
        date.getFullYear(),
        date.getMonth(),
        date.getDate() + 1,
      ).getTime();
      const untilMidnight = Math.max(100, nextMidnight - now + 50);
      timer = setTimeout(refresh, Math.min(60_000, untilMidnight));
    };

    const appStateSubscription = AppState.addEventListener('change', (state) => {
      active = state === 'active';
      if (active) refresh();
      else if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    });
    const unsubscribeClock = subscribeToServerClock(refresh);
    refresh();

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      appStateSubscription.remove();
      unsubscribeClock();
    };
  }, []);
}
