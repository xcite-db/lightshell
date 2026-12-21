// What kind of screen and pointer the app is on, for the parts that differ on phones and tablets.

import { useEffect, useState } from 'react';

/** True while the window answers a media query: a narrow screen, a finger for a pointer. */
export function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const changed = () => setOn(list.matches);
    changed();
    list.addEventListener('change', changed);
    return () => list.removeEventListener('change', changed);
  }, [query]);
  return on;
}

/** Phones, and tablets held upright: the project list is a drawer and the tab bar has two rows. */
export const NARROW = '(max-width: 860px)';
/** A finger for a pointer, and so a keyboard on the screen that lacks Tab, arrows and Ctrl. */
export const TOUCH = '(pointer: coarse)';
