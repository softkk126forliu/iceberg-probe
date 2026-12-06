import { useEffect, useState } from 'react';
import { App } from './App.js';
import { InitiatorPortal } from './initiator/InitiatorPortal.js';
import { ObserverSelfCheck } from './initiator/ObserverSelfCheck.js';
import { clearVolatileBrowserStorage } from './state/urlToken.js';

type RouteSurface = 'respondent' | 'initiator' | 'observer';

function resolveRouteSurface(pathname: string): RouteSurface {
  if (pathname === '/initiator' || pathname.startsWith('/initiator/')) {
    return 'initiator';
  }
  if (pathname === '/observer' || pathname.startsWith('/observer/')) {
    return 'observer';
  }
  return 'respondent';
}

/**
 * Top-level role & route isolator (§5.1, §7.3).
 *
 * Mounts AT MOST ONE surface (`App` for respondents, `InitiatorPortal` for initiators,
 * or `ObserverSelfCheck` for project lead self-inspection). Switching surfaces completely
 * unmounts the previous component tree so `ics_` and `icb_` credentials never coexist.
 */
export function RootRouter() {
  const [surface, setSurface] = useState<RouteSurface>(() =>
    resolveRouteSurface(window.location.pathname),
  );

  useEffect(() => {
    const handlePopState = () => {
      const next = resolveRouteSurface(window.location.pathname);
      setSurface((prev) => {
        if (prev !== next) {
          clearVolatileBrowserStorage();
        }
        return next;
      });
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  if (surface === 'initiator') {
    return <InitiatorPortal key="surface-initiator" />;
  }
  if (surface === 'observer') {
    return <ObserverSelfCheck key="surface-observer" />;
  }
  return <App key="surface-respondent" />;
}
