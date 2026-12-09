import { useEffect, useState } from 'react';
import * as Network from 'expo-network';

function isNetworkAvailable(state: Network.NetworkState): boolean {
  return state.isConnected === true && state.isInternetReachable !== false;
}

export function useNetworkAvailability(): boolean {
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    let active = true;
    const subscription = Network.addNetworkStateListener((state) => {
      if (active) setAvailable(isNetworkAvailable(state));
    });
    void Network.getNetworkStateAsync()
      .then((state) => {
        if (active) setAvailable(isNetworkAvailable(state));
      })
      .catch(() => {
        if (active) setAvailable(false);
      });

    return () => {
      active = false;
      subscription.remove();
    };
  }, []);

  return available;
}
