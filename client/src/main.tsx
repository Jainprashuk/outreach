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
                <ErrorBoundary>
                  <App />
                </ErrorBoundary>
                {/* Sibling of <App /> so it survives client-side navigation. It
                    opens at most once a day, for urgent items you haven't seen
                    (InterviewContext keeps that memory in localStorage). */}
                <InterviewReminders />
                {/* After InterviewReminders, so it sits on top when both open. */}
                <IdlePauseModal />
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
