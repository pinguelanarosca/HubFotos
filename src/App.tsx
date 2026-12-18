import { useCallback, useEffect, useRef, useState } from 'react';
import { AccountsView } from './components/AccountsView';
import { GalleryView } from './components/GalleryView';
import { SetupChecklistView } from './components/SetupChecklistView';
import { TakeoutImportView } from './components/TakeoutImportView';
import { TopBar } from './components/TopBar';
import { UpdateStatusBanner } from './components/UpdateStatusBanner';
import {
  fetchAccounts,
  fetchEnvironment,
  fetchUpdateStatus,
  startAppUpdate,
} from './lib/api';
import type {
  AccountDTO,
  AppView,
  EnvironmentInfo,
  UpdateStatusDTO,
} from './types';

export default function App() {
  const [activeView, setActiveView] = useState<AppView>('galeria');
  const [accounts, setAccounts] = useState<AccountDTO[]>([]);
  const [maxAccounts, setMaxAccounts] = useState(9);
  const [envInfo, setEnvInfo] = useState<EnvironmentInfo | null>(null);
  const [oauthBanner, setOauthBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [updateStatus, setUpdateStatus] = useState<UpdateStatusDTO | null>(null);
  const [showUpdateBanner, setShowUpdateBanner] = useState(false);
  const [reconnectingAfterRestart, setReconnectingAfterRestart] = useState(false);
  const pollTimerRef = useRef<number | null>(null);
  const reconnectDeadlineRef = useRef<number>(0);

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

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const schedulePoll = useCallback(() => {
    stopPolling();
    pollTimerRef.current = window.setTimeout(async () => {
      try {
        const next = await fetchUpdateStatus();
        setReconnectingAfterRestart(false);
        reconnectDeadlineRef.current = 0;
        setUpdateStatus(next);
        setShowUpdateBanner(true);
        if (next.inProgress) {
          schedulePoll();
        } else {
          await loadState();
        }
      } catch {
        // Durante o reinício automático do serviço, a conexão pode cair temporariamente
        if (!reconnectDeadlineRef.current) {
          reconnectDeadlineRef.current = Date.now() + 60_000;
        }
        if (Date.now() < reconnectDeadlineRef.current) {
          setReconnectingAfterRestart(true);
          schedulePoll();
        } else {
          setReconnectingAfterRestart(false);
          setUpdateStatus((prev) =>
            prev
              ? {
                  ...prev,
                  inProgress: false,
                  phase: 'failed',
                  error: 'Tempo esgotado aguardando o serviço voltar após o reinício.',
                }
              : prev,
          );
        }
      }
    }, 550);
  }, [loadState, stopPolling]);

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

    void (async () => {
      try {
        const initialUpdate = await fetchUpdateStatus();
        if (initialUpdate.inProgress) {
          setUpdateStatus(initialUpdate);
          setShowUpdateBanner(true);
          schedulePoll();
        }
      } catch {
        // Silencioso
      }
    })();

    return () => stopPolling();
  }, [loadState, schedulePoll, stopPolling]);

  const handleTriggerUpdate = async () => {
    try {
      const started = await startAppUpdate();
      setUpdateStatus(started);
      setShowUpdateBanner(true);
      setReconnectingAfterRestart(false);
      reconnectDeadlineRef.current = 0;
      if (started.inProgress) {
        schedulePoll();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Não foi possível iniciar atualização.';
      setShowUpdateBanner(true);
      setUpdateStatus((prev) => ({
        runId: prev?.runId ?? null,
        phase: 'failed',
        inProgress: prev?.inProgress ?? false,
        message: msg,
        repoUrl: envInfo?.updateRepoUrl ?? 'https://github.com/pinguelanarosca/HubFotos.git',
        branch: envInfo?.updateBranch ?? 'main',
        installedCommit: envInfo?.installedCommit ?? null,
        remoteCommit: prev?.remoteCommit ?? null,
        previousCommit: prev?.previousCommit ?? null,
        conflictFiles: prev?.conflictFiles ?? [],
        error: msg,
        logs: prev?.logs ?? [],
        startedAt: prev?.startedAt ?? null,
        finishedAt: prev?.finishedAt ?? null,
        updatedAt: new Date().toISOString(),
      }));
    }
  };

  return (
    <div className="min-h-screen bg-stone-50 text-slate-900">
      <TopBar
        activeView={activeView}
        onNavigate={setActiveView}
        accountCount={accounts.length}
        maxAccounts={maxAccounts}
        onConnectAccount={() => setActiveView('contas')}
        onTriggerUpdate={handleTriggerUpdate}
        updating={Boolean(updateStatus?.inProgress || reconnectingAfterRestart)}
      />

      <main className="mx-auto max-w-[1440px] px-4 py-8 sm:px-6">
        {showUpdateBanner && updateStatus && (
          <UpdateStatusBanner
            status={updateStatus}
            reconnecting={reconnectingAfterRestart}
            onDismiss={() => setShowUpdateBanner(false)}
          />
        )}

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
            redirectUri={
              envInfo?.redirectUri || `${window.location.origin}/oauth/google/callback`
            }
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

        {activeView === 'configuracao' && (
          <SetupChecklistView
            envInfo={envInfo}
            updateStatus={updateStatus}
            onTriggerUpdate={handleTriggerUpdate}
            updating={Boolean(updateStatus?.inProgress || reconnectingAfterRestart)}
          />
        )}
      </main>
    </div>
  );
}
