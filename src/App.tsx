import { useCallback, useEffect, useState } from 'react';
import { AccountsView } from './components/AccountsView';
import { GalleryView } from './components/GalleryView';
import { SetupChecklistView } from './components/SetupChecklistView';
import { TakeoutImportView } from './components/TakeoutImportView';
import { TopBar } from './components/TopBar';
import { fetchAccounts, fetchEnvironment } from './lib/api';
import type { AccountDTO, AppView, EnvironmentInfo } from './types';

export default function App() {
  const [activeView, setActiveView] = useState<AppView>('galeria');
  const [accounts, setAccounts] = useState<AccountDTO[]>([]);
  const [maxAccounts, setMaxAccounts] = useState(9);
  const [envInfo, setEnvInfo] = useState<EnvironmentInfo | null>(null);
  const [oauthBanner, setOauthBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const loadState = useCallback(async () => {
    try {
      const [env, accs] = await Promise.all([fetchEnvironment(), fetchAccounts()]);
      setEnvInfo(env);
      setAccounts(accs.accounts);
      setMaxAccounts(accs.maxAccounts);
    } catch {
      // Silencioso
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const oauthResult = params.get('oauth');
    const motivo = params.get('motivo');
    if (oauthResult === 'ok') {
      setOauthBanner({ kind: 'ok', text: 'Conta Google conectada e validada na Drive API v3.' });
      setActiveView('contas');
      window.history.replaceState({}, '', '/');
    } else if (oauthResult === 'erro') {
      setOauthBanner({ kind: 'err', text: motivo || 'Falha na autenticação Google OAuth.' });
      setActiveView('contas');
      window.history.replaceState({}, '', '/');
    }
    void loadState();
  }, [loadState]);

  return (
    <div className="min-h-screen bg-stone-50 text-slate-900">
      <TopBar
        activeView={activeView}
        onNavigate={setActiveView}
        accountCount={accounts.length}
        maxAccounts={maxAccounts}
        onConnectAccount={() => setActiveView('contas')}
      />

      <main className="mx-auto max-w-[1440px] px-4 py-8 sm:px-6">
        {oauthBanner && (
          <div
            role={oauthBanner.kind === 'err' ? 'alert' : 'status'}
            className={`mb-6 flex items-center justify-between gap-4 rounded-lg border p-4 text-sm ${
              oauthBanner.kind === 'err'
                ? 'border-red-300 bg-red-50 text-red-900'
                : 'border-emerald-300 bg-emerald-50 text-emerald-900'
            }`}
          >
            <span>{oauthBanner.text}</span>
            <button
              type="button"
              onClick={() => setOauthBanner(null)}
              className="text-xs font-medium underline"
            >
              Fechar
            </button>
          </div>
        )}

        {activeView === 'galeria' && (
          <GalleryView
            accounts={accounts}
            envInfo={envInfo}
            onGoToAccounts={() => setActiveView('contas')}
            onGoToTakeout={() => setActiveView('takeout')}
          />
        )}

        {activeView === 'contas' && (
          <AccountsView
            accounts={accounts}
            maxAccounts={maxAccounts}
            oauthConfigured={Boolean(envInfo?.oauthConfigured)}
            redirectUri={envInfo?.redirectUri || `${window.location.origin}/auth/callback`}
            onRefreshAccounts={loadState}
            onOpenSetup={() => setActiveView('configuracao')}
          />
        )}

        {activeView === 'takeout' && (
          <TakeoutImportView
            accounts={accounts}
            maxAccounts={maxAccounts}
            onImportComplete={loadState}
          />
        )}

        {activeView === 'configuracao' && <SetupChecklistView envInfo={envInfo} />}
      </main>
    </div>
  );
}
