import { useEffect, useState } from 'react';
import { queryIsFlatpak } from './api/index.ts';

/** Tracks whether the app runs inside a Flatpak sandbox. */
export function useIsFlatpak(): boolean {
  const [isFlatpak, setIsFlatpak] = useState(false);
  useEffect(() => {
    let active = true;
    void queryIsFlatpak().then((value) => {
      if (active) setIsFlatpak(value === true);
    });
    return () => {
      active = false;
    };
  }, []);
  return isFlatpak;
}
