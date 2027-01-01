import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';
import { installLogging } from './logging/logger';
import { initLiveUpdates } from './updates/liveUpdate';
import { initHarnessBridge } from './harness/bridge';

installLogging();
void initLiveUpdates();
// No-op unless the page was opened with ?harness=1 (see harness.html).
initHarnessBridge();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
