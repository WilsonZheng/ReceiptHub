import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { initTheme } from './lib/theme';
import { removeLegacyAiSettings } from './lib/settings';
import './index.css';

initTheme();
// AI fill signs in through the proxy now: old pasted tokens and keys have no use left on the device
removeLegacyAiSettings();
void navigator.storage?.persist?.();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
