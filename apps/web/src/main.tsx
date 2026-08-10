import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App';
import { ToastProvider } from './components/Toast';
import './index.css';
import { AuthProvider } from './lib/auth';
import { RealtimeProvider } from './lib/realtime';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Realtime drives invalidation, so aggressive polling is unnecessary; refetch on focus
      // covers the case where the socket dropped without us noticing.
      staleTime: 15_000,
      refetchOnWindowFocus: true,
      retry: (failureCount, error) => failureCount < 2 && !String(error).includes('401'),
    },
  },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider>
          <ToastProvider>
            <RealtimeProvider>
              <App />
            </RealtimeProvider>
          </ToastProvider>
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err: unknown) => {
      // Offline support is optional, but a failed registration should not be invisible.
      console.warn('Service worker registration failed.', err);
    });
  });
}
