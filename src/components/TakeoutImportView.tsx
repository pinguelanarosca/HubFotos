import { useEffect, useState } from 'react';
import { FolderOpen, FileArchive, ArrowUp, ChevronDown, ChevronRight } from 'lucide-react';
import {
  browseLocalTakeoutDir,
  createLocalAccountSlot,
  fetchTakeoutBatches,
  importTakeoutBatch,
} from '../lib/api';
import type { AccountDTO, TakeoutBatchDTO } from '../types';

interface TakeoutImportViewProps {
  accounts: AccountDTO[];
  maxAccounts: number;
  onImportComplete: () => Promise<void>;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes === undefined) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function TakeoutImportView({
  accounts,
  maxAccounts,
  onImportComplete,
}: TakeoutImportViewProps) {
  const [selectedAccountSub, setSelectedAccountSub] = useState<string>(accounts[0]?.sub ?? '');
  const [sourcePath, setSourcePath] = useState('');
  const [batches, setBatches] = useState<TakeoutBatchDTO[]>([]);
  const [importing, setImporting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [browserOpen, setBrowserOpen] = useState(false);
  const [currentDir, setCurrentDir] = useState('');
  const [parentDir, setParentDir] = useState<string | null>(null);
  const [dirEntries, setDirEntries] = useState<
    Array<{ name: string; path: string; kind: 'dir' | 'zip'; sizeBytes: number | null }>
  >([]);
  const [loadingDir, setLoadingDir] = useState(false);

  const [quickEmail, setQuickEmail] = useState('');
  const [expandedBatchId, setExpandedBatchId] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedAccountSub && accounts.length > 0) {
      setSelectedAccountSub(accounts[0]!.sub);
    }
  }, [accounts, selectedAccountSub]);

  const loadBatches = async () => {
    try {
      const res = await fetchTakeoutBatches();
      setBatches(res.batches);
    } catch {
      // Silencioso
    }
  };

  useEffect(() => {
    void loadBatches();
  }, []);

  const loadDirectory = async (dir?: string) => {
    setLoadingDir(true);
    try {
      const listing = await browseLocalTakeoutDir(dir);
      setCurrentDir(listing.currentDir);
      setParentDir(listing.parentDir);
      setDirEntries(listing.entries);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao listar diretório local.',
      });
    } finally {
      setLoadingDir(false);
    }
  };

  const handleOpenBrowser = async () => {
    setBrowserOpen(true);
    await loadDirectory();
  };

  const handleQuickCreateAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    try {
      const created = await createLocalAccountSlot(quickEmail);
      setQuickEmail('');
      setSelectedAccountSub(created.sub);
      await onImportComplete();
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao criar conta local.',
      });
    }
  };

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedAccountSub || !sourcePath.trim()) return;
    setFeedback(null);
    setImporting(true);
    try {
      const res = await importTakeoutBatch(selectedAccountSub, sourcePath.trim());
      setFeedback({
        kind: 'ok',
        text: `Lote concluído: ${res.importedCount} novo(s), ${res.updatedCount} atualizado(s) sem duplicidade, ${res.ignoredCount} ignorado(s), ${res.missingMetadataCount} sem metadados JSON.`,
      });
      await loadBatches();
      await onImportComplete();
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Falha na importação do Google Takeout.',
      });
      await loadBatches();
    } finally {
      setImporting(false);
    }
  };

  return (
    <section className="space-y-8">
      <div className="border-b border-slate-200 pb-6">
        <div className="max-w-3xl space-y-2">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-900">
            Importar acervo histórico do Google Takeout
          </h1>
          <p className="text-sm leading-relaxed text-slate-600">
            A API do Google Fotos não permite mais listar a biblioteca inteira. Para o acervo histórico, selecione uma
            pasta extraída ou arquivo <code className="text-xs">.zip</code> do Google Takeout diretamente no disco local.
          </p>
          <p className="text-xs leading-relaxed text-slate-500">
            Leitura em fluxo: os arquivos originais são preservados no local de origem e nunca são copiados ou extraídos
            em duplicidade para o SSD. Exportações do Takeout representam fotografias históricas do momento da exportação,
            não sincronização contínua.
          </p>
        </div>
      </div>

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

      {accounts.length === 0 && (
        <form
          onSubmit={handleQuickCreateAccount}
          className="rounded-lg border border-slate-200 bg-white p-5 space-y-3"
        >
          <h2 className="font-display text-sm font-semibold text-slate-900">
            1. Registre a conta Google dona do lote (até {maxAccounts} contas)
          </h2>
          <p className="text-xs text-slate-600">
            Nenhuma conta cadastrada ainda. Informe o e-mail da conta correspondente a este arquivo do Takeout.
          </p>
          <div className="flex flex-col gap-3 sm:flex-row">
            <input
              type="email"
              required
              value={quickEmail}
              onChange={(e) => setQuickEmail(e.target.value)}
              placeholder="minhaconta@gmail.com"
              className="flex-1 rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-700 focus:outline-none"
            />
            <button
              type="submit"
              className="rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 whitespace-nowrap"
            >
              Registrar conta
            </button>
          </div>
        </form>
      )}

      <form
        onSubmit={handleImport}
        className="rounded-lg border border-slate-200 bg-white p-6 space-y-5"
      >
        <div className="grid gap-5 md:grid-cols-2">
          <label className="space-y-1.5 text-sm font-medium text-slate-700">
            <span>Conta Google vinculada ao lote</span>
            <select
              required
              value={selectedAccountSub}
              onChange={(e) => setSelectedAccountSub(e.target.value)}
              className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-blue-700 focus:outline-none"
            >
              <option value="" disabled>
                Selecione uma conta...
              </option>
              {accounts.map((acc) => (
                <option key={acc.sub} value={acc.sub}>
                  {acc.email} ({acc.sub.startsWith('local:') ? 'Somente Takeout' : 'OAuth'})
                </option>
              ))}
            </select>
          </label>

          <div className="space-y-1.5 text-sm font-medium text-slate-700">
            <label htmlFor="takeout-source-path">Caminho local da pasta extraída ou arquivo .zip</label>
            <div className="flex gap-2">
              <input
                id="takeout-source-path"
                type="text"
                required
                value={sourcePath}
                onChange={(e) => setSourcePath(e.target.value)}
                placeholder="/home/usuario/Downloads/takeout-fotos.zip"
                className="flex-1 rounded-md border border-slate-300 px-3 py-2 font-mono text-xs text-slate-900 focus:border-blue-700 focus:outline-none"
              />
              <button
                type="button"
                onClick={handleOpenBrowser}
                className="rounded-md border border-slate-300 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-100 whitespace-nowrap"
              >
                Explorar Ubuntu
              </button>
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-3 border-t border-slate-100 pt-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-slate-500">
            Proteções ativas: bloqueio de path traversal (Zip-Slip), limite de 5 MiB por JSON auxiliar, proteção contra
            Zip-Bomb e reimportação idempotente sem duplicar registros.
          </p>
          <button
            type="submit"
            disabled={importing || !selectedAccountSub || !sourcePath.trim()}
            className="rounded-md bg-slate-900 px-5 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-300 whitespace-nowrap shrink-0"
          >
            {importing ? 'Lendo em fluxo...' : 'Iniciar importação em fluxo'}
          </button>
        </div>
      </form>

      {browserOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Selecionar pasta ou ZIP local"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
        >
          <div className="w-full max-w-2xl rounded-lg border border-slate-200 bg-white p-6 space-y-4">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900">
                  Selecionar pasta ou arquivo .zip local
                </h2>
                <p className="mt-0.5 font-mono text-xs text-slate-500 break-all">{currentDir}</p>
              </div>
              {parentDir && (
                <button
                  type="button"
                  onClick={() => loadDirectory(parentDir)}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                >
                  <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                  Subir nível
                </button>
              )}
            </div>

            <div className="max-h-80 divide-y divide-slate-100 overflow-y-auto rounded-md border border-slate-200">
              {loadingDir ? (
                <p className="p-4 text-sm text-slate-600">Lendo diretório...</p>
              ) : dirEntries.length === 0 ? (
                <p className="p-4 text-sm text-slate-600">Nenhuma pasta ou arquivo .zip visível aqui.</p>
              ) : (
                dirEntries.map((entry) => (
                  <div
                    key={entry.path}
                    className="flex items-center justify-between gap-3 px-3 py-2 text-sm hover:bg-slate-50"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (entry.kind === 'dir') {
                          void loadDirectory(entry.path);
                        } else {
                          setSourcePath(entry.path);
                          setBrowserOpen(false);
                        }
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left text-slate-800"
                    >
                      {entry.kind === 'dir' ? (
                        <FolderOpen className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
                      ) : (
                        <FileArchive className="h-4 w-4 shrink-0 text-blue-700" aria-hidden="true" />
                      )}
                      <span className="truncate">{entry.name}</span>
                    </button>
                    <div className="flex items-center gap-3 shrink-0">
                      {entry.sizeBytes !== null && (
                        <span className="font-mono text-xs text-slate-400 tabular-nums">
                          {formatBytes(entry.sizeBytes)}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setSourcePath(entry.path);
                          setBrowserOpen(false);
                        }}
                        className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                      >
                        Selecionar
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                onClick={() => {
                  setSourcePath(currentDir);
                  setBrowserOpen(false);
                }}
                className="rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50"
              >
                Usar pasta atual
              </button>
              <button
                type="button"
                onClick={() => setBrowserOpen(false)}
                className="rounded-md px-4 py-2 text-sm font-medium text-slate-600 hover:bg-slate-100"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="space-y-3">
        <h2 className="font-display text-base font-semibold text-slate-900">
          Lotes de importação registrados
        </h2>

        {batches.length === 0 ? (
          <p className="rounded-lg border border-slate-200 bg-white p-6 text-sm text-slate-600">
            Nenhum lote do Google Takeout foi importado ainda.
          </p>
        ) : (
          <div className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
            {batches.map((b) => {
              const isExpanded = expandedBatchId === b.id;
              return (
                <div key={b.id} className="p-5 space-y-3">
                  <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm">
                        <span className="font-semibold text-slate-900">{b.accountEmail}</span>
                        <span aria-hidden="true" className="text-slate-300">·</span>
                        <span className="text-slate-700">
                          {b.sourceType === 'zip' ? 'Arquivo ZIP (fluxo)' : 'Pasta local'}
                        </span>
                        <span aria-hidden="true" className="text-slate-300">·</span>
                        <span
                          className={
                            b.status === 'concluido'
                              ? 'font-medium text-emerald-700'
                              : b.status === 'erro'
                                ? 'font-medium text-red-700'
                                : 'font-medium text-amber-700'
                          }
                        >
                          {b.status === 'concluido'
                            ? 'Concluído'
                            : b.status === 'erro'
                              ? 'Erro'
                              : 'Em andamento'}
                        </span>
                      </div>
                      <p className="font-mono text-xs text-slate-500 break-all">{b.sourcePath}</p>
                      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-600 tabular-nums">
                        <span>{b.importedCount} novo(s)</span>
                        <span aria-hidden="true">·</span>
                        <span>{b.updatedCount} atualizado(s)</span>
                        <span aria-hidden="true">·</span>
                        <span>{b.ignoredCount} ignorado(s)</span>
                        <span aria-hidden="true">·</span>
                        <span>{b.missingMetadataCount} sem metadados JSON</span>
                      </div>
                      {b.errorMessage && <p className="text-xs text-red-700">{b.errorMessage}</p>}
                    </div>

                    {(b.ignoredItems.length > 0 || b.missingMetadataItems.length > 0) && (
                      <button
                        type="button"
                        onClick={() => setExpandedBatchId(isExpanded ? null : b.id)}
                        className="inline-flex items-center gap-1.5 self-start rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                      >
                        {isExpanded ? (
                          <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        Detalhes de ignorados / sem metadados
                      </button>
                    )}
                  </div>

                  {isExpanded && (
                    <div className="grid gap-4 border-t border-slate-100 pt-3 md:grid-cols-2">
                      <div className="space-y-1.5">
                        <h3 className="text-xs font-semibold text-slate-800">
                          Itens ignorados ({b.ignoredCount})
                        </h3>
                        {b.ignoredItems.length === 0 ? (
                          <p className="text-xs text-slate-500">Nenhum item ignorado.</p>
                        ) : (
                          <ul className="max-h-48 space-y-1 overflow-y-auto text-xs text-slate-600">
                            {b.ignoredItems.map((it, idx) => (
                              <li key={idx} className="font-mono break-all">
                                {it.path} — <span className="font-sans text-slate-500">{it.reason}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div className="space-y-1.5">
                        <h3 className="text-xs font-semibold text-slate-800">
                          Mídias sem JSON auxiliar ({b.missingMetadataCount})
                        </h3>
                        {b.missingMetadataItems.length === 0 ? (
                          <p className="text-xs text-slate-500">Todas as mídias tiveram JSON correspondente.</p>
                        ) : (
                          <ul className="max-h-48 space-y-1 overflow-y-auto text-xs text-slate-600">
                            {b.missingMetadataItems.map((it, idx) => (
                              <li key={idx} className="font-mono break-all">
                                {it.path} — <span className="font-sans text-slate-500">{it.reason}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
