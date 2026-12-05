import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { AppProvider } from './context/AppContext';
import { ToastProvider } from './context/ToastContext';
import { SessionProvider } from './context/SessionContext';
import { InterviewProvider } from './context/InterviewContext';
import { ActionQueueProvider } from './context/ActionQueueContext';
import { NotificationProvider } from './context/NotificationContext';
import { PulseProvider } from './context/PulseContext';
import InterviewReminders from './components/InterviewReminders';
import IdlePauseModal from './components/IdlePauseModal';
import { PaletteProvider } from './components/palette/PaletteContext';
import CommandPalette from './components/palette/CommandPalette';
import PaletteHint from './components/palette/PaletteHint';
import ErrorBoundary from './components/ErrorBoundary';
import { installGlobalIssueHandlers } from './lib/issueReporter';
import './styles/pages.css';
import './styles/theme.css';
import './styles/responsive.css';
import './styles/polish.css';

installGlobalIssueHandlers();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter basename="/app">
      <SessionProvider>
        <ToastProvider>
          <AppProvider>
            <InterviewProvider>
              <PulseProvider>
              <ActionQueueProvider>
                <NotificationProvider>
                {/* The command palette (⌘K): inside every data provider so its commands can
                    use them, outside the routes so it isn't rebuilt on each page. */}
                <PaletteProvider>
                <ErrorBoundary>
                  <App />
                </ErrorBoundary>
                <CommandPalette />
                <PaletteHint />
                {/* Sibling of <App /> so it survives client-side navigation. It
                    opens at most once a day, for urgent items you haven't seen
                    (InterviewContext keeps that memory in localStorage). */}
                <InterviewReminders />
                {/* After InterviewReminders, so it sits on top when both open. */}
                <IdlePauseModal />
                </PaletteProvider>
                </NotificationProvider>
              </ActionQueueProvider>
              </PulseProvider>
            </InterviewProvider>
          </AppProvider>
        </ToastProvider>
      </SessionProvider>
    </BrowserRouter>
  </React.StrictMode>,
);
