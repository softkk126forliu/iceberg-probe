import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';
import './styles.css';

// Security invariant (§5.2): Do NOT register any Service Worker or offline cache.
const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Missing #root container');
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
