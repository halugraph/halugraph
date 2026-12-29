/**
 * *(mobile first, spec §13.6)* Whether the page has its phone form: the **Phone layout** setting this browser shares with the
 * editor (`shared/phoneLayout.ts`), followed live — a turned phone, a resized window, a choice made in another tab. In the phone
 * form the page reaches under a notch, and does not zoom (`shared/pageZoom.ts`) unless **Allow zoom** is on.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { changesAllowZoom, lockZoom, readAllowZoom, storeAllowZoom } from '../../shared/pageZoom';
import { changesPhoneLayout, looksLikePhone, phoneForm, readPhoneLayout, storePhoneLayout, type PhoneLayout } from '../../shared/phoneLayout';
import { reachEdges } from '../../shared/visibleArea';

interface PhoneContextValue {
  /** The page is in its phone form. */
  phone: boolean;
  /** The window looks like a phone's, but the choice is **Never**: the way back must be easy to find. */
  refused: boolean;
  choice: PhoneLayout;
  choose(choice: PhoneLayout): void;
  allowZoom: boolean;
  setAllowZoom(on: boolean): void;
}

const PhoneContext = createContext<PhoneContextValue>({ phone: false, refused: false, choice: 'auto', choose: () => {}, allowZoom: false, setAllowZoom: () => {} });

const storage = () => window.localStorage;

export function PhoneProvider({ children }: { children: ReactNode }) {
  const [choice, setChoice] = useState<PhoneLayout>(() => readPhoneLayout(storage));
  const [phone, setPhone] = useState(() => phoneForm(choice, window));
  const [small, setSmall] = useState(() => looksLikePhone(window));
  const [allowZoom, setAllow] = useState(() => readAllowZoom(storage));
  useEffect(() => {
    const follow = () => {
      setPhone(phoneForm(choice, window));
      setSmall(looksLikePhone(window));
    };
    const otherTab = (e: StorageEvent) => {
      if (changesPhoneLayout(e)) setChoice(readPhoneLayout(storage));
      if (changesAllowZoom(e)) setAllow(readAllowZoom(storage));
    };
    follow();
    window.addEventListener('resize', follow);
    window.addEventListener('storage', otherTab);
    return () => {
      window.removeEventListener('resize', follow);
      window.removeEventListener('storage', otherTab);
    };
  }, [choice]);
  useEffect(() => (phone ? reachEdges(document) : undefined), [phone]);
  useEffect(() => (phone && !allowZoom ? lockZoom(document) : undefined), [phone, allowZoom]);
  const choose = useCallback((next: PhoneLayout) => {
    storePhoneLayout(next, storage);
    setChoice(next);
    setPhone(phoneForm(next, window));
  }, []);
  const setAllowZoom = useCallback((on: boolean) => {
    storeAllowZoom(on, storage);
    setAllow(on);
  }, []);
  const value = useMemo(() => ({ phone, refused: small && choice === 'never', choice, choose, allowZoom, setAllowZoom }), [phone, small, choice, choose, allowZoom, setAllowZoom]);
  return <PhoneContext.Provider value={value}>{children}</PhoneContext.Provider>;
}

export const usePhone = (): PhoneContextValue => useContext(PhoneContext);
