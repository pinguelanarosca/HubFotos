import { useState } from 'react';
import { Folder, RefreshCw, Unplug, UserPlus, AlertTriangle } from 'lucide-react';
import {
  createLocalAccountSlot,
  disconnectAccount,
  fetchDriveFolders,
  fetchOAuthUrl,
  saveSelectedDriveFolders,
  syncAccountDrive,
} from '../lib/api';
import type { AccountDTO, AccountStatus, SelectedDriveFolder } from '../types';

interface AccountsViewProps {
  accounts: AccountDTO[];
  maxAccounts: number;
  oauthConfigured: boolean;
  redirectUri: string;
  onRefreshAccounts: () => Promise<void>;
  onOpenSetup: () => void;
}

const STATUS_LABELS: Record<AccountStatus, string> = {
  conectada: 'Conectada',
  configuracao_ausente: 'Configuração ausente',
  consentimento_negado: 'Consentimento negado',
  token_expirado: 'Token expirado',
  escopo_insuficiente: 'Escopo insuficiente',
  erro_sincronizacao: 'Erro de sincronização',
  somente_takeout: 'Somente Takeout (sem OAuth)',
};

const STATUS_TEXT_CLASS: Record<AccountStatus, string> = {
  conectada: 'text-emerald-700',
  configuracao_ausente: 'text-amber-700',
  consentimento_negado: 'text-red-700',
  token_expirado: 'text-amber-700',
  escopo_insuficiente: 'text-red-700',
  erro_sincronizacao: 'text-red-700',
  somente_takeout: 'text-slate-700',
};

export function AccountsView({
  accounts,
  maxAccounts,
  oauthConfigured,
  redirectUri,
  onRefreshAccounts,
  onOpenSetup,
}: AccountsViewProps) {
  const [scopeMode, setScopeMode] = useState<'drive.readonly' | 'drive.file'>('drive.readonly');
  const [busySub, setBusySub] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [localEmail, setLocalEmail] = useState('');
  const [localName, setLocalName] = useState('');
  const [addingLocal, setAddingLocal] = useState(false);

  const [folderModalSub, setFolderModalSub] = useState<string | null>(null);
  const [availableFolders, setAvailableFolders] = useState<SelectedDriveFolder[]>([]);
  const [draftFolders, setDraftFolders] = useState<SelectedDriveFolder[]>([]);
  const [loadingFolders, setLoadingFolders] = useState(false);

  const [disconnectModalAccount, setDisconnectModalAccount] = useState<AccountDTO | null>(null);

  const launchOAuthPopup = async (reconnectSub?: string) => {
    setFeedback(null);
    setConnecting(true);
    try {
      const { url } = await fetchOAuthUrl({ scopeMode, reconnectSub });
      const popup = window.open(url, 'hub_midia_oauth', 'width=600,height=720');
      if (!popup) {
        setConnecting(false);
        setFeedback({
          kind: 'err',
          text: 'O navegador bloqueou o popup de autorização. Permita popups para este endereço e tente novamente.',
        });
        return;
      }

      const handleMessage = async (event: MessageEvent) => {
        if (event.origin !== window.location.origin) return;
        if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
          window.removeEventListener('message', handleMessage);
          setConnecting(false);
          setFeedback({
            kind: 'ok',
            text: event.data.message || 'Conta Google conectada e validada na Drive API v3.',
          });
          await onRefreshAccounts();
        } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
          window.removeEventListener('message', handleMessage);
          setConnecting(false);
          setFeedback({
            kind: 'err',
            text: event.data.error || 'Autorização OAuth não concluída.',
          });
          await onRefreshAccounts();
        }
      };
      window.addEventListener('message', handleMessage);

      const timer = window.setInterval(async () => {
        if (!popup.closed) return;
        window.clearInterval(timer);
        window.removeEventListener('message', handleMessage);
        setConnecting(false);
        await onRefreshAccounts();
      }, 600);
    } catch (err) {
      setConnecting(false);
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Falha ao iniciar fluxo OAuth.',
      });
    }
  };

  const handleSync = async (sub: string) => {
    setFeedback(null);
    setBusySub(sub);
    try {
      const res = await syncAccountDrive(sub);
      setFeedback({
        kind: 'ok',
        text: `Sincronização concluída: ${res.totalSynced} item(ns) processado(s) em ${res.pages} página(s) (${res.inserted} novo(s), ${res.updated} atualizado(s)).`,
      });
      await onRefreshAccounts();
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao sincronizar Drive.',
      });
      await onRefreshAccounts();
    } finally {
      setBusySub(null);
    }
  };

  const handleOpenFolders = async (account: AccountDTO) => {
    setFeedback(null);
    setFolderModalSub(account.sub);
    setDraftFolders(account.selectedFolders);
    setLoadingFolders(true);
    try {
      const res = await fetchDriveFolders(account.sub);
      setAvailableFolders(res.folders);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Não foi possível listar pastas do Drive.',
      });
      setFolderModalSub(null);
    } finally {
      setLoadingFolders(false);
    }
  };

  const handleToggleFolder = (folder: SelectedDriveFolder) => {
    setDraftFolders((prev) =>
      prev.some((f) => f.id === folder.id)
        ? prev.filter((f) => f.id !== folder.id)
        : [...prev, folder],
    );
  };

  const handleSaveFolders = async () => {
    if (!folderModalSub) return;
    setBusySub(folderModalSub);
    try {
      await saveSelectedDriveFolders(folderModalSub, draftFolders);
      setFolderModalSub(null);
      setFeedback({
        kind: 'ok',
        text:
          draftFolders.length > 0
            ? `Sincronização limitada a ${draftFolders.length} pasta(s) selecionada(s).`
            : 'Filtro de pastas removido; a sincronização listará todas as mídias acessíveis.',
      });
      await onRefreshAccounts();
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao salvar pastas selecionadas.',
      });
    } finally {
      setBusySub(null);
    }
  };

  const handleConfirmDisconnect = async (removeData: boolean) => {
    if (!disconnectModalAccount) return;
    const sub = disconnectModalAccount.sub;
    setBusySub(sub);
    try {
      await disconnectAccount(sub, removeData);
      setDisconnectModalAccount(null);
      setFeedback({
        kind: 'ok',
        text: removeData
          ? 'Conta desconectada e registros removidos do índice local.'
          : 'Credenciais OAuth da conta removidas; as demais contas permanecem inalteradas.',
      });
      await onRefreshAccounts();
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao desconectar conta.',
      });
    } finally {
      setBusySub(null);
    }
  };

  const handleCreateLocalSlot = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setAddingLocal(true);
    try {
      await createLocalAccountSlot(localEmail, localName || undefined);
      setLocalEmail('');
      setLocalName('');
      setFeedback({
        kind: 'ok',
        text: 'Conta registrada para lotes do Google Takeout. Você pode conectá-la ao Drive via OAuth quando desejar.',
      });
      await onRefreshAccounts();
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao registrar conta.',
      });
    } finally {
      setAddingLocal(false);
    }
  };

  return (
    <section className="space-y-8">
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-6 xl:flex-row xl:items-end xl:justify-between">
        <div className="max-w-2xl space-y-2">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-900">
            Contas Google conectadas ({accounts.length}/{maxAccounts})
          </h1>
          <p className="text-sm leading-relaxed text-slate-600">
            Cada conta é autorizada separadamente via Google OAuth 2.0 oficial (PKCE + state), identificada pelo{' '}
            <code className="text-xs text-slate-800">sub</code> e validada na Drive API v3 antes de exibir o estado{' '}
            <strong className="font-medium text-slate-900">Conectada</strong>. Tokens ficam protegidos apenas no backend local.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 sm:flex-nowrap shrink-0">
          <label className="flex items-center gap-2 text-sm text-slate-700 whitespace-nowrap">
            <span>Escopo Drive:</span>
            <select
              value={scopeMode}
              onChange={(e) => setScopeMode(e.target.value as 'drive.readonly' | 'drive.file')}
              className="rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-700 focus:outline-none"
            >
              <option value="drive.readonly">drive.readonly (leitura completa)</option>
              <option value="drive.file">drive.file (somente arquivos selecionados)</option>
            </select>
          </label>
          <button
            type="button"
            disabled={connecting || accounts.length >= maxAccounts || !oauthConfigured}
            onClick={() => launchOAuthPopup()}
            className="inline-flex items-center gap-2 rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-300 whitespace-nowrap shrink-0"
          >
            <UserPlus className="h-4 w-4" aria-hidden="true" />
            {connecting ? 'Aguardando Google...' : 'Conectar conta Google'}
          </button>
        </div>
      </div>

      {!oauthConfigured && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <p className="font-semibold">Estado do sistema: Configuração ausente</p>
              <p className="text-amber-900">
                Defina <code className="text-xs">GOOGLE_CLIENT_ID</code> e{' '}
                <code className="text-xs">GOOGLE_CLIENT_SECRET</code> no backend local e cadastre o callback{' '}
                <code className="text-xs">{redirectUri}</code> no Google Cloud.
              </p>
            </div>
            <button
              type="button"
              onClick={onOpenSetup}
              className="rounded-md border border-amber-700 bg-white px-3 py-2 text-xs font-medium text-amber-950 hover:bg-amber-100 whitespace-nowrap shrink-0"
            >
              Ver instruções de configuração
            </button>
          </div>
        </div>
      )}

      {feedback && (
        <div
          role={feedback.kind === 'err' ? 'alert' : 'status'}
          className={`rounded-lg border p-4 text-sm ${
            feedback.kind === 'err'
              ? 'border-red-300 bg-red-50 text-red-900'
              : 'border-emerald-300 bg-emerald-50 text-emerald-900'
          }`}
        >
          {feedback.text}
        </div>
      )}

      <div className="rounded-lg border border-slate-200 bg-white p-4 text-xs leading-relaxed text-slate-600">
        <strong className="font-semibold text-slate-800">Nota sobre escopo restrito e Modo de Teste:</strong>{' '}
        O escopo <code className="text-slate-800">drive.readonly</code> é classificado como restrito pelo Google. Em uso
        pessoal no Google Cloud Console (tela de consentimento em modo <em>Testing</em>), cadastre todas as até 9 contas
        pessoais na lista de <em>Test users</em> (limite de 100 usuários; refresh tokens em modo de teste expiram em 7
        dias). Se apenas <code className="text-slate-800">drive.file</code> estiver disponível, o aplicativo exibirá
        explicitamente <em>Somente arquivos selecionados</em>.
      </div>

      {accounts.length === 0 ? (
        <div className="rounded-lg border border-slate-200 bg-white p-8 text-center">
          <h2 className="font-display text-base font-semibold text-slate-900">
            Nenhuma conta Google conectada ou registrada
          </h2>
          <p className="mx-auto mt-2 max-w-xl text-sm text-slate-600">
            Conecte até 9 contas Google para sincronizar metadados de fotos e vídeos do Google Drive, ou registre uma
            conta abaixo para vincular lotes locais do Google Takeout.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
          {accounts.map((acc) => {
            const isBusy = busySub === acc.sub;
            const canUseDrive = acc.status !== 'somente_takeout' && acc.scopeMode !== 'none';
            return (
              <div
                key={acc.sub}
                className="flex flex-col gap-4 p-5 lg:flex-row lg:items-center lg:justify-between"
              >
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <span className="font-display text-base font-semibold text-slate-900">
                      {acc.email}
                    </span>
                    <span aria-hidden="true" className="text-slate-300">
                      ·
                    </span>
                    <span className={`text-sm font-medium ${STATUS_TEXT_CLASS[acc.status]}`}>
                      {STATUS_LABELS[acc.status]}
                    </span>
                    <span aria-hidden="true" className="text-slate-300">
                      ·
                    </span>
                    <span className="text-xs text-slate-600">
                      {acc.scopeMode === 'drive.readonly'
                        ? 'Acesso integral somente leitura (drive.readonly)'
                        : acc.scopeMode === 'drive.file'
                          ? 'Somente arquivos selecionados (drive.file)'
                          : 'Sem escopo Drive ativo'}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500 tabular-nums">
                    <span className="font-mono">sub: {acc.sub}</span>
                    <span aria-hidden="true">·</span>
                    <span>{acc.mediaCount} mídia(s) ({acc.driveCount} Drive / {acc.takeoutCount} Takeout)</span>
                    {acc.lastSyncAt && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Última sincronização: {new Date(acc.lastSyncAt).toLocaleString('pt-BR')}</span>
                      </>
                    )}
                    {acc.selectedFolders.length > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>
                          Pastas Drive ({acc.selectedFolders.length}):{' '}
                          {acc.selectedFolders.map((f) => f.name).join(', ')}
                        </span>
                      </>
                    )}
                  </div>

                  {acc.statusDetail && (
                    <p className="text-xs text-red-700">{acc.statusDetail}</p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {canUseDrive && (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleSync(acc.sub)}
                        className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${isBusy ? 'animate-spin' : ''}`} aria-hidden="true" />
                        Sincronizar Drive
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleOpenFolders(acc)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap"
                      >
                        <Folder className="h-3.5 w-3.5" aria-hidden="true" />
                        Pastas Drive
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    disabled={connecting || !oauthConfigured}
                    onClick={() => launchOAuthPopup(acc.sub)}
                    className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap"
                  >
                    {acc.status === 'conectada' ? 'Reconectar' : 'Conectar / Renovar'}
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setDisconnectModalAccount(acc)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-red-200 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 whitespace-nowrap"
                  >
                    <Unplug className="h-3.5 w-3.5" aria-hidden="true" />
                    Desconectar
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <form
        onSubmit={handleCreateLocalSlot}
        className="rounded-lg border border-slate-200 bg-white p-5 space-y-4"
      >
        <div className="space-y-1">
          <h2 className="font-display text-sm font-semibold text-slate-900">
            Registrar conta para Google Takeout (antes ou sem OAuth do Drive)
          </h2>
          <p className="text-xs text-slate-600">
            Permite vincular arquivos locais do Google Takeout a um dos {maxAccounts} slots por e-mail. Se você conectar
            essa mesma conta via Google OAuth depois, os lotes do Takeout serão unificados automaticamente ao{' '}
            <code className="text-xs">sub</code> oficial.
          </p>
        </div>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className="flex-1 space-y-1 text-xs font-medium text-slate-700">
            <span>E-mail da conta Google</span>
            <input
              type="email"
              required
              value={localEmail}
              onChange={(e) => setLocalEmail(e.target.value)}
              placeholder="conta@gmail.com"
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-700 focus:outline-none"
            />
          </label>
          <label className="flex-1 space-y-1 text-xs font-medium text-slate-700">
            <span>Rótulo opcional</span>
            <input
              type="text"
              value={localName}
              onChange={(e) => setLocalName(e.target.value)}
              placeholder="Ex.: Arquivo pessoal 2"
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-700 focus:outline-none"
            />
          </label>
          <button
            type="submit"
            disabled={addingLocal || accounts.length >= maxAccounts}
            className="rounded-md border border-slate-300 bg-slate-50 px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            {addingLocal ? 'Registrando...' : 'Registrar slot'}
          </button>
        </div>
      </form>

      {folderModalSub && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Selecionar pastas do Google Drive"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
        >
          <div className="w-full max-w-lg rounded-lg border border-slate-200 bg-white p-6 space-y-4">
            <div className="space-y-1">
              <h2 className="font-display text-base font-semibold text-slate-900">
                Limitar sincronização a pastas selecionadas
              </h2>
              <p className="text-xs text-slate-600">
                Deixe todas desmarcadas para listar todas as fotos e vídeos acessíveis na conta.
              </p>
            </div>

            {loadingFolders ? (
              <p className="py-6 text-sm text-slate-600">Carregando pastas do Google Drive...</p>
            ) : availableFolders.length === 0 ? (
              <p className="py-6 text-sm text-slate-600">Nenhuma pasta encontrada nesta conta.</p>
            ) : (
              <div className="max-h-72 space-y-1 overflow-y-auto rounded-md border border-slate-200 p-2">
                {availableFolders.map((folder) => {
                  const checked = draftFolders.some((f) => f.id === folder.id);
                  return (
                    <label
                      key={folder.id}
                      className="flex cursor-pointer items-center justify-between rounded px-2.5 py-2 text-sm hover:bg-slate-50"
                    >
                      <span className="flex items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleToggleFolder(folder)}
                        />
                        <span className="text-slate-800">{folder.name}</span>
                      </span>
                      <span className="font-mono text-xs text-slate-400">{folder.id.slice(0, 10)}</span>
                    </label>
                  );
                })}
              </div>
            )}

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setFolderModalSub(null)}
                className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleSaveFolders}
                className="rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800"
              >
                Salvar seleção
              </button>
            </div>
          </div>
        </div>
      )}

      {disconnectModalAccount && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Desconectar conta Google"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
        >
          <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-6 space-y-4">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" aria-hidden="true" />
              <div className="space-y-1">
                <h2 className="font-display text-base font-semibold text-slate-900">
                  Desconectar {disconnectModalAccount.email}
                </h2>
                <p className="text-xs leading-relaxed text-slate-600">
                  Apenas esta conta será desconectada; as demais contas continuarão ativas. Escolha se deseja manter os
                  metadados já indexados no SQLite ou remover a conta e seus itens do índice local.
                </p>
              </div>
            </div>

            <div className="flex flex-col gap-2 pt-2">
              <button
                type="button"
                onClick={() => handleConfirmDisconnect(false)}
                className="w-full rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50"
              >
                Remover apenas tokens OAuth (manter índice local)
              </button>
              <button
                type="button"
                onClick={() => handleConfirmDisconnect(true)}
                className="w-full rounded-md bg-red-700 px-4 py-2 text-sm font-medium text-white hover:bg-red-800"
              >
                Remover conta e apagar seu índice local
              </button>
              <button
                type="button"
                onClick={() => setDisconnectModalAccount(null)}
                className="w-full rounded-md px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100"
              >
                Cancelar
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
