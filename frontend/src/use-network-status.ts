import { useSyncExternalStore } from "react";

function subscribe(change: () => void) {
  window.addEventListener("online", change);
  window.addEventListener("offline", change);
  return () => {
    window.removeEventListener("online", change);
    window.removeEventListener("offline", change);
  };
}

// An online signal allows a retry. The server still decides availability and access.
export function useNetworkStatus() {
  return useSyncExternalStore(subscribe, () => navigator.onLine);
}
