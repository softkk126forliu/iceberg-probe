import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RootRouter } from './RootRouter.js';
import './styles.css';
import './initiator/initiator.css';

// Security invariant (§5.2 / §5.3): Do NOT register any Service Worker or offline cache.
const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Missing #root container');
}

createRoot(rootEl).render(
  <StrictMode>
    <RootRouter />
  </StrictMode>,
);
