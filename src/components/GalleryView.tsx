import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckSquare,
  Download,
  Film,
  Image as ImageIcon,
  Pause,
  Play,
  ScanSearch,
  Square,
  SquareX,
  Trash2,
  X,
} from 'lucide-react';
import {
  addMediaPeople,
  addMediaTags,
  cancelAdultAnalysisJob,
  cancelZipSession,
  createZipSession,
  fetchAdultAnalysisStatus,
  fetchMedia,
  pauseAdultAnalysisJob,
  removeMediaPerson,
  removeMediaTag,
  resumeAdultAnalysisJob,
  startAdultAnalysisJob,
  updateMediaAdultStatus,
  wipeDerivedLocalData,
} from '../lib/api';
import type {
  AccountDTO,
  AdultAnalysisJobDTO,
  AdultAnalysisScope,
  AdultStatus,
  EnvironmentInfo,
  MediaFiltersState,
  MediaItemDTO,
  ZipSessionDTO,
} from '../types';

interface GalleryViewProps {
  accounts: AccountDTO[];
  envInfo: EnvironmentInfo | null;
  onGoToAccounts: () => void;
  onGoToTakeout: () => void;
}

const EMPTY_FILTERS: MediaFiltersState = {
  accountSub: '',
  origin: '',
  mediaType: '',
  dateFrom: '',
  dateTo: '',
  albumOrFolder: '',
  search: '',
  tag: '',
  person: '',
  adultStatus: '',
};

const ADULT_STATUS_LABELS: Record<AdultStatus, string> = {
  nao_analisado: 'Não analisado',
  analisando: 'Analisando...',
  possivel_conteudo_adulto: 'Possível conteúdo adulto',
  sem_sinal_detectado: 'Sem sinal detectado',
  falha_na_analise: 'Falha na análise',
  nao_sinalizado: 'Não sinalizado',
  revisado_manualmente: 'Revisado manualmente',
};

function formatSecondsPt(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes === undefined) return 'Tamanho desconhecido';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDatePt(iso: string | null): string {
  if (!iso) return 'Sem data';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? 'Sem data' : d.toLocaleDateString('pt-BR');
}

export function GalleryView({
  accounts,
  envInfo,
  onGoToAccounts,
  onGoToTakeout,
}: GalleryViewProps) {
  const [filters, setFilters] = useState<MediaFiltersState>(EMPTY_FILTERS);
  const [items, setItems] = useState<MediaItemDTO[]>([]);
  const [total, setTotal] = useState(0);
  const [totalInLibrary, setTotalInLibrary] = useState(0);
  const [filterOptions, setFilterOptions] = useState<{
    albums: string[];
    tags: string[];
    people: string[];
  }>({ albums: [], tags: [], people: [] });
  const [loading, setLoading] = useState(true);
  const [offset, setOffset] = useState(0);
  const pageSize = 60;

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkTagInput, setBulkTagInput] = useState('');
  const [bulkPersonInput, setBulkPersonInput] = useState('');
  const [bulkAdultStatus, setBulkAdultStatus] = useState<AdultStatus>('revisado_manualmente');
  const [bulkLowConfidence, setBulkLowConfidence] = useState(false);

  const [activeItem, setActiveItem] = useState<MediaItemDTO | null>(null);
  const [failedPreviews, setFailedPreviews] = useState<Set<string>>(new Set());
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [zipSession, setZipSession] = useState<ZipSessionDTO | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);

  const [showAdultPanel, setShowAdultPanel] = useState(false);
  const [adultScope, setAdultScope] = useState<AdultAnalysisScope>('all');
  const [adultAccountSub, setAdultAccountSub] = useState('');
  const [adultFolder, setAdultFolder] = useState('');
  const [adultOnlyNew, setAdultOnlyNew] = useState(true);
  const [adultDenseVideo, setAdultDenseVideo] = useState(false);
  const [adultJob, setAdultJob] = useState<AdultAnalysisJobDTO | null>(null);
  const [dismissedJobId, setDismissedJobId] = useState<string | null>(null);
  const [startingAdultJob, setStartingAdultJob] = useState(false);

  const loadGallery = useCallback(
    async (targetOffset = offset) => {
      setLoading(true);
      try {
        const res = await fetchMedia(filters, pageSize, targetOffset);
        setItems(res.items);
        setTotal(res.total);
        setTotalInLibrary(res.filterOptions.totalMedia);
        setFilterOptions({
          albums: res.filterOptions.albums,
          tags: res.filterOptions.tags,
          people: res.filterOptions.people,
        });
        setActiveItem((curr) =>
          curr ? res.items.find((i) => i.id === curr.id) ?? curr : null,
        );
      } catch (err) {
        setFeedback({
          kind: 'err',
          text: err instanceof Error ? err.message : 'Erro ao carregar galeria.',
        });
      } finally {
        setLoading(false);
      }
    },
    [filters, offset],
  );

  useEffect(() => {
    void loadGallery(offset);
  }, [loadGallery, offset]);

  const refreshAdultJobStatus = useCallback(async () => {
    try {
      const res = await fetchAdultAnalysisStatus();
      setAdultJob(res.job);
    } catch {
      // ignore background poll error
    }
  }, []);

  useEffect(() => {
    void refreshAdultJobStatus();
  }, [refreshAdultJobStatus]);

  useEffect(() => {
    if (!adultJob || adultJob.status !== 'em_andamento') return;
    const pollTimer = window.setInterval(() => {
      void fetchAdultAnalysisStatus()
        .then((res) => {
          setAdultJob(res.job);
          if (!res.job || res.job.status !== 'em_andamento') {
            void loadGallery(offset);
          }
        })
        .catch(() => {});
    }, 1000);
    const galleryTimer = window.setInterval(() => {
      void loadGallery(offset);
    }, 3000);
    return () => {
      window.clearInterval(pollTimer);
      window.clearInterval(galleryTimer);
    };
  }, [adultJob?.id, adultJob?.status, loadGallery, offset]);

  useEffect(() => {
    return () => {
      eventSourceRef.current?.close();
    };
  }, []);

  const updateFilter = <K extends keyof MediaFiltersState>(key: K, val: MediaFiltersState[K]) => {
    setOffset(0);
    setFilters((prev) => ({ ...prev, [key]: val }));
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllOnPage = () => {
    if (items.length === 0) return;
    const allSelected = items.every((i) => selectedIds.has(i.id));
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(items.map((i) => i.id)));
    }
  };

  const handleBulkAddTag = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedIds.size === 0 || !bulkTagInput.trim()) return;
    try {
      await addMediaTags(Array.from(selectedIds), [bulkTagInput.trim()]);
      setBulkTagInput('');
      await loadGallery(offset);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao aplicar etiqueta.',
      });
    }
  };

  const handleBulkAddPerson = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedIds.size === 0 || !bulkPersonInput.trim()) return;
    try {
      await addMediaPeople(Array.from(selectedIds), [bulkPersonInput.trim()]);
      setBulkPersonInput('');
      await loadGallery(offset);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao aplicar pessoa.',
      });
    }
  };

  const handleBulkAdultUpdate = async () => {
    if (selectedIds.size === 0) return;
    try {
      await updateMediaAdultStatus(Array.from(selectedIds), bulkAdultStatus, bulkLowConfidence);
      await loadGallery(offset);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao atualizar revisão.',
      });
    }
  };

  const handleWipeDerivedLocal = async () => {
    setFeedback(null);
    try {
      const res = await wipeDerivedLocalData();
      setFeedback({
        kind: 'ok',
        text: `Dados derivados apagados localmente: ${res.deletedPeopleCount} rótulo(s) de pessoa removido(s) e ${res.resetAdultCount} revisão(ões) redefinida(s) para "Não analisado".`,
      });
      await loadGallery(offset);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Falha ao apagar dados derivados.',
      });
    }
  };

  const handleSingleDownload = async (item: MediaItemDTO) => {
    setFeedback(null);
    if (!item.canDownload) {
      setFeedback({
        kind: 'err',
        text: `${item.name}: download bloqueado pelas permissões na origem (Google Drive).`,
      });
      return;
    }
    try {
      const resp = await fetch(`/api/media/${encodeURIComponent(item.id)}/download`, {
        credentials: 'include',
      });
      if (!resp.ok) {
        const errBody = (await resp.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || `Falha no download (HTTP ${resp.status}).`);
      }
      const blob = await resp.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = item.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(blobUrl);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao baixar original.',
      });
    }
  };

  const handleStartBatchZip = async () => {
    if (selectedIds.size === 0) return;
    setFeedback(null);
    try {
      const session = await createZipSession(Array.from(selectedIds));
      setZipSession(session);

      eventSourceRef.current?.close();
      const es = new EventSource(
        `/api/downloads/zip-sessions/${encodeURIComponent(session.id)}/events`,
      );
      eventSourceRef.current = es;
      es.onmessage = (evt) => {
        const snapshot = JSON.parse(evt.data) as ZipSessionDTO;
        setZipSession(snapshot);
        if (
          snapshot.status === 'concluido' ||
          snapshot.status === 'cancelado' ||
          snapshot.status === 'erro'
        ) {
          es.close();
          eventSourceRef.current = null;
        }
      };

      const link = document.createElement('a');
      link.href = `/api/downloads/zip-sessions/${encodeURIComponent(session.id)}/stream`;
      link.download = 'hub-midia-selecao.zip';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao iniciar download ZIP em fluxo.',
      });
    }
  };

  const handleCancelBatchZip = async () => {
    if (!zipSession) return;
    try {
      await cancelZipSession(zipSession.id);
    } catch {
      // ignore
    }
  };

  const handleOpenAdultPanel = () => {
    if (!showAdultPanel) {
      if (selectedIds.size > 0) setAdultScope('selected');
      else if (filters.albumOrFolder) {
        setAdultScope('folder');
        setAdultFolder(filters.albumOrFolder);
      } else if (filters.accountSub) {
        setAdultScope('account');
        setAdultAccountSub(filters.accountSub);
      } else {
        setAdultScope('all');
      }
      if (!adultAccountSub && accounts.length > 0) {
        setAdultAccountSub(accounts[0]!.sub);
      }
      if (!adultFolder && filterOptions.albums.length > 0) {
        setAdultFolder(filterOptions.albums[0]!);
      }
    }
    setShowAdultPanel((v) => !v);
  };

  const handleStartAdultJob = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setStartingAdultJob(true);
    try {
      const res = await startAdultAnalysisJob({
        scopeType: adultScope,
        accountSub: adultScope === 'account' ? adultAccountSub : null,
        albumOrFolder: adultScope === 'folder' ? adultFolder : null,
        mediaIds: adultScope === 'selected' ? Array.from(selectedIds) : undefined,
        onlyNewOrChanged: adultOnlyNew,
        denseVideo: adultDenseVideo,
      });
      setDismissedJobId(null);
      setAdultJob(res.job);
      setShowAdultPanel(false);
      await loadGallery(offset);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao iniciar análise automática.',
      });
    } finally {
      setStartingAdultJob(false);
    }
  };

  const handlePauseAdultJob = async () => {
    if (!adultJob) return;
    try {
      const res = await pauseAdultAnalysisJob(adultJob.id);
      setAdultJob(res.job);
      await loadGallery(offset);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao pausar lote.',
      });
    }
  };

  const handleResumeAdultJob = async () => {
    if (!adultJob) return;
    try {
      const res = await resumeAdultAnalysisJob(adultJob.id);
      setDismissedJobId(null);
      setAdultJob(res.job);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao retomar lote.',
      });
    }
  };

  const handleCancelAdultJob = async () => {
    if (!adultJob) return;
    try {
      const res = await cancelAdultAnalysisJob(adultJob.id);
      setAdultJob(res.job);
      await loadGallery(offset);
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Erro ao cancelar lote.',
      });
    }
  };

  if (loading && totalInLibrary === 0 && items.length === 0) {
    return (
      <section className="mx-auto max-w-2xl py-16 text-center">
        <p className="text-sm text-slate-600">Verificando índice local de mídias...</p>
      </section>
    );
  }

  if (!loading && totalInLibrary === 0) {
    return (
      <section className="mx-auto max-w-2xl py-16 text-center space-y-6">
        <div className="space-y-2">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-900">
            Nenhuma mídia conectada ou importada
          </h1>
          <p className="text-sm leading-relaxed text-slate-600">
            O Hub de Mídia exibe apenas fotos e vídeos reais das suas contas autorizadas no Google Drive ou de lotes
            locais do Google Takeout. Nenhuma imagem de exemplo ou dado fictício é pré-carregado.
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            onClick={onGoToAccounts}
            className="rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 whitespace-nowrap"
          >
            Conectar conta Google
          </button>
          <button
            type="button"
            onClick={onGoToTakeout}
            className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap"
          >
            Importar Google Takeout
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="space-y-6">
      <div className="flex flex-col gap-3 border-b border-slate-200 pb-5 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-900">
            Galeria unificada ({total} de {totalInLibrary})
          </h1>
          <p className="mt-1 text-xs text-slate-600">
            Sinalizações de revisão nunca ocultam, desfocam ou apagam arquivos. Nenhuma mídia é enviada ao Gemini ou a
            serviços externos.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleOpenAdultPanel}
            className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap"
          >
            <ScanSearch className="h-3.5 w-3.5" aria-hidden="true" />
            Analisar conteúdo adulto
          </button>
          <button
            type="button"
            onClick={selectAllOnPage}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
          >
            {items.length > 0 && items.every((i) => selectedIds.has(i.id))
              ? 'Desmarcar página'
              : 'Selecionar página'}
          </button>
          <button
            type="button"
            onClick={handleWipeDerivedLocal}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            Apagar dados derivados locais
          </button>
        </div>
      </div>

      {envInfo && (
        <div className="rounded-lg border border-slate-200 bg-white p-4 text-xs leading-relaxed text-slate-600 space-y-1">
          <p>
            <strong className="font-semibold text-slate-800">Classificação local de conteúdo adulto:</strong>{' '}
            {envInfo.localAnalysis.adultClassifierAvailable
              ? 'Disponível localmente (CPU offline).'
              : 'Automação indisponível neste ambiente.'}{' '}
            {envInfo.localAnalysis.adultClassifierReason}
          </p>
          <p>
            <strong className="font-semibold text-slate-800">Pessoas / agrupamento facial local:</strong>{' '}
            {envInfo.localAnalysis.faceGroupingReason}
          </p>
        </div>
      )}

      {showAdultPanel && (
        <form
          onSubmit={handleStartAdultJob}
          className="rounded-lg border border-slate-300 bg-white p-5 space-y-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-900">
                Analisar conteúdo adulto (processamento local em CPU)
              </h2>
              <p className="mt-0.5 text-xs text-slate-600">
                Analisa mídia do Drive sob demanda (token já autorizado) e Takeout diretamente da pasta ou ZIP sem
                gravar cópias permanentes nem enviar arquivos a APIs externas. Revisões manuais têm prioridade e nunca
                são sobrescritas.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowAdultPanel(false)}
              className="text-xs font-medium text-slate-600 hover:text-slate-900"
            >
              Fechar
            </button>
          </div>

          <div className="grid gap-3 md:grid-cols-2">
            <label className="space-y-1 text-xs font-medium text-slate-700">
              <span>Escopo do lote</span>
              <select
                value={adultScope}
                onChange={(e) => setAdultScope(e.target.value as AdultAnalysisScope)}
                className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
              >
                <option value="all">Toda a mídia indexada ({totalInLibrary})</option>
                <option value="selected">Itens selecionados ({selectedIds.size})</option>
                <option value="account">Uma conta Google</option>
                <option value="folder">Uma pasta / álbum</option>
              </select>
            </label>

            {adultScope === 'account' && (
              <label className="space-y-1 text-xs font-medium text-slate-700">
                <span>Conta alvo</span>
                <select
                  value={adultAccountSub}
                  onChange={(e) => setAdultAccountSub(e.target.value)}
                  className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                >
                  <option value="">Selecione a conta...</option>
                  {accounts.map((acc) => (
                    <option key={acc.sub} value={acc.sub}>
                      {acc.email} ({acc.mediaCount})
                    </option>
                  ))}
                </select>
              </label>
            )}

            {adultScope === 'folder' && (
              <label className="space-y-1 text-xs font-medium text-slate-700">
                <span>Pasta ou álbum</span>
                <select
                  value={adultFolder}
                  onChange={(e) => setAdultFolder(e.target.value)}
                  className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
                >
                  <option value="">Selecione a pasta/álbum...</option>
                  {filterOptions.albums.map((alb) => (
                    <option key={alb} value={alb}>
                      {alb}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-5 text-xs text-slate-700">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={adultOnlyNew}
                onChange={(e) => setAdultOnlyNew(e.target.checked)}
              />
              <span>Analisar apenas itens novos, alterados ou com falha</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={adultDenseVideo}
                onChange={(e) => setAdultDenseVideo(e.target.checked)}
              />
              <span>Reanálise mais densa em vídeos (amostragem a cada ~1,5s até 45 quadros)</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
            <p className="text-xs text-slate-500">
              {envInfo?.localAnalysis.adultModelMetadata
                ? `${envInfo.localAnalysis.adultModelMetadata.name} (${envInfo.localAnalysis.adultModelMetadata.version}, licença ${envInfo.localAnalysis.adultModelMetadata.license}) · `
                : ''}
              Um detector de nudez não cobre todo tipo de conteúdo adulto e a amostragem pode deixar passar cenas
              curtas.
            </p>
            <button
              type="submit"
              disabled={
                startingAdultJob ||
                !envInfo?.localAnalysis.adultClassifierAvailable ||
                (adultScope === 'selected' && selectedIds.size === 0) ||
                (adultScope === 'account' && !adultAccountSub) ||
                (adultScope === 'folder' && !adultFolder)
              }
              className="rounded-md bg-slate-900 px-4 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-300 whitespace-nowrap"
            >
              {startingAdultJob ? 'Iniciando lote...' : 'Iniciar análise em lote'}
            </button>
          </div>
        </form>
      )}

      {adultJob && adultJob.id !== dismissedJobId && (
        <div className="rounded-lg border border-slate-300 bg-white p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5">
              <p className="text-sm font-semibold text-slate-900 tabular-nums">
                Análise automática ({adultJob.scopeLabel}): {adultJob.processedCount}/{adultJob.totalItems} item(ns)
                {adultJob.denseVideo ? ' · Vídeo denso' : ''}
                {adultJob.onlyNewOrChanged ? ' · Apenas novos/alterados' : ''}
              </p>
              <p className="text-xs text-slate-600 tabular-nums">
                Estado:{' '}
                <strong className="font-medium text-slate-800">
                  {adultJob.status === 'em_andamento'
                    ? `Analisando ${adultJob.currentItemName || '...'}`
                    : adultJob.status === 'pausado'
                      ? 'Pausado (retomável após reinício)'
                      : adultJob.status === 'concluido'
                        ? 'Concluído'
                        : adultJob.status === 'cancelado'
                          ? 'Cancelado'
                          : adultJob.status === 'erro'
                            ? `Erro: ${adultJob.errorMessage || 'falha desconhecida'}`
                            : 'Aguardando'}
                </strong>{' '}
                · Possível conteúdo adulto: {adultJob.flaggedCount} · Sem sinal: {adultJob.cleanCount} · Falhas:{' '}
                {adultJob.failedCount} · Revisão manual preservada: {adultJob.skippedManualCount}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {adultJob.status === 'em_andamento' && (
                <button
                  type="button"
                  onClick={handlePauseAdultJob}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                  Pausar
                </button>
              )}
              {adultJob.status === 'pausado' && (
                <button
                  type="button"
                  onClick={handleResumeAdultJob}
                  className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  Retomar
                </button>
              )}
              {(adultJob.status === 'em_andamento' || adultJob.status === 'pausado') && (
                <button
                  type="button"
                  onClick={handleCancelAdultJob}
                  className="inline-flex items-center gap-1 rounded-md border border-red-300 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50"
                >
                  <SquareX className="h-3.5 w-3.5" aria-hidden="true" />
                  Cancelar
                </button>
              )}
              {adultJob.status !== 'em_andamento' && adultJob.status !== 'pausado' && (
                <button
                  type="button"
                  onClick={() => setDismissedJobId(adultJob.id)}
                  className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Fechar resumo
                </button>
              )}
            </div>
          </div>

          {adultJob.totalItems > 0 && (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                className="h-full bg-slate-900 transition-all"
                style={{
                  width: `${Math.min(
                    100,
                    Math.round((adultJob.processedCount / adultJob.totalItems) * 100),
                  )}%`,
                }}
              />
            </div>
          )}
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

      <div className="rounded-lg border border-slate-200 bg-white p-4 space-y-3">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <label className="space-y-1 text-xs font-medium text-slate-700">
            <span>Nome ou pasta</span>
            <input
              type="search"
              value={filters.search}
              onChange={(e) => updateFilter('search', e.target.value)}
              placeholder="Buscar arquivo..."
              className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900 focus:border-blue-700 focus:outline-none"
            />
          </label>

          <label className="space-y-1 text-xs font-medium text-slate-700">
            <span>Conta</span>
            <select
              value={filters.accountSub}
              onChange={(e) => updateFilter('accountSub', e.target.value)}
              className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
            >
              <option value="">Todas as contas</option>
              {accounts.map((acc) => (
                <option key={acc.sub} value={acc.sub}>
                  {acc.email}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1 text-xs font-medium text-slate-700">
            <span>Origem</span>
            <select
              value={filters.origin}
              onChange={(e) => updateFilter('origin', e.target.value as MediaFiltersState['origin'])}
              className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
            >
              <option value="">Todas</option>
              <option value="drive">Google Drive</option>
              <option value="takeout">Google Takeout</option>
            </select>
          </label>

          <label className="space-y-1 text-xs font-medium text-slate-700">
            <span>Tipo</span>
            <select
              value={filters.mediaType}
              onChange={(e) =>
                updateFilter('mediaType', e.target.value as MediaFiltersState['mediaType'])
              }
              className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
            >
              <option value="">Fotos e vídeos</option>
              <option value="photo">Fotos</option>
              <option value="video">Vídeos</option>
            </select>
          </label>

          <label className="space-y-1 text-xs font-medium text-slate-700">
            <span>Álbum / Pasta</span>
            <select
              value={filters.albumOrFolder}
              onChange={(e) => updateFilter('albumOrFolder', e.target.value)}
              className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
            >
              <option value="">Todos</option>
              {filterOptions.albums.map((alb) => (
                <option key={alb} value={alb}>
                  {alb}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <label className="space-y-1 text-xs font-medium text-slate-700">
            <span>Data inicial</span>
            <input
              type="date"
              value={filters.dateFrom}
              onChange={(e) => updateFilter('dateFrom', e.target.value)}
              className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900"
            />
          </label>

          <label className="space-y-1 text-xs font-medium text-slate-700">
            <span>Data final</span>
            <input
              type="date"
              value={filters.dateTo}
              onChange={(e) => updateFilter('dateTo', e.target.value)}
              className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900"
            />
          </label>

          <label className="space-y-1 text-xs font-medium text-slate-700">
            <span>Etiqueta</span>
            <select
              value={filters.tag}
              onChange={(e) => updateFilter('tag', e.target.value)}
              className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
            >
              <option value="">Todas</option>
              {filterOptions.tags.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1 text-xs font-medium text-slate-700">
            <span>Pessoa</span>
            <select
              value={filters.person}
              onChange={(e) => updateFilter('person', e.target.value)}
              className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
            >
              <option value="">Todas</option>
              {filterOptions.people.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1 text-xs font-medium text-slate-700">
            <span>Conteúdo adulto</span>
            <select
              value={filters.adultStatus}
              onChange={(e) =>
                updateFilter('adultStatus', e.target.value as MediaFiltersState['adultStatus'])
              }
              className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900"
            >
              <option value="">Todos os estados</option>
              <option value="nao_analisado">Não analisado</option>
              <option value="analisando">Analisando</option>
              <option value="possivel_conteudo_adulto">Possível conteúdo adulto</option>
              <option value="sem_sinal_detectado">Sem sinal detectado</option>
              <option value="falha_na_analise">Falha na análise</option>
              <option value="revisado_manualmente">Revisado manualmente</option>
              <option value="nao_sinalizado">Não sinalizado (manual)</option>
              <option value="baixa_confianca">Confiança baixa</option>
            </select>
          </label>
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => {
              setOffset(0);
              setFilters(EMPTY_FILTERS);
            }}
            className="text-xs font-medium text-slate-600 underline-offset-2 hover:text-slate-900 hover:underline"
          >
            Limpar filtros
          </button>
        </div>
      </div>

      {selectedIds.size > 0 && (
        <div className="rounded-lg border border-slate-300 bg-white p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-sm font-semibold text-slate-900 tabular-nums">
              {selectedIds.size} item(ns) selecionado(s)
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleStartBatchZip}
                className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Baixar ZIP em fluxo
              </button>
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Limpar seleção
              </button>
            </div>
          </div>

          <div className="grid gap-3 border-t border-slate-100 pt-3 md:grid-cols-3">
            <form onSubmit={handleBulkAddTag} className="flex gap-2">
              <input
                type="text"
                value={bulkTagInput}
                onChange={(e) => setBulkTagInput(e.target.value)}
                placeholder="Nova etiqueta (ex.: Viagem de julho)"
                className="min-w-0 flex-1 rounded-md border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900"
              />
              <button
                type="submit"
                className="rounded-md border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 whitespace-nowrap"
              >
                Aplicar etiqueta
              </button>
            </form>

            <form onSubmit={handleBulkAddPerson} className="flex gap-2">
              <input
                type="text"
                value={bulkPersonInput}
                onChange={(e) => setBulkPersonInput(e.target.value)}
                placeholder="Pessoa (ex.: Pessoa X)"
                className="min-w-0 flex-1 rounded-md border border-slate-300 px-2.5 py-1.5 text-xs text-slate-900"
              />
              <button
                type="submit"
                className="rounded-md border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 whitespace-nowrap"
              >
                Marcar pessoa
              </button>
            </form>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={bulkAdultStatus}
                onChange={(e) => setBulkAdultStatus(e.target.value as AdultStatus)}
                className="min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
              >
                <option value="revisado_manualmente">Revisado manualmente</option>
                <option value="possivel_conteudo_adulto">Possível conteúdo adulto</option>
                <option value="sem_sinal_detectado">Sem sinal detectado</option>
                <option value="nao_sinalizado">Não sinalizado</option>
                <option value="nao_analisado">Redefinir (Não analisado)</option>
              </select>
              <label className="flex items-center gap-1 text-xs text-slate-700 whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={bulkLowConfidence}
                  onChange={(e) => setBulkLowConfidence(e.target.checked)}
                />
                Baixa conf.
              </label>
              <button
                type="button"
                onClick={handleBulkAdultUpdate}
                className="rounded-md border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100 whitespace-nowrap"
              >
                Salvar revisão
              </button>
            </div>
          </div>
        </div>
      )}

      {zipSession && (
        <div className="rounded-lg border border-slate-300 bg-white p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5 text-sm">
              <p className="font-semibold text-slate-900 tabular-nums">
                Download ZIP em fluxo: {zipSession.completedCount}/{zipSession.totalItems} item(ns) ·{' '}
                {formatBytes(zipSession.bytesStreamed)}
              </p>
              <p className="text-xs text-slate-600">
                Estado:{' '}
                {zipSession.status === 'baixando'
                  ? `Transferindo ${zipSession.currentItemName || '...'}`
                  : zipSession.status === 'concluido'
                    ? 'Concluído'
                    : zipSession.status === 'cancelado'
                      ? 'Cancelado pelo usuário'
                      : zipSession.status === 'erro'
                        ? 'Erro na geração do fluxo'
                        : 'Preparando...'}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {zipSession.status === 'baixando' && (
                <button
                  type="button"
                  onClick={handleCancelBatchZip}
                  className="rounded-md border border-red-300 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50"
                >
                  Cancelar download
                </button>
              )}
              {zipSession.status !== 'baixando' && (
                <button
                  type="button"
                  onClick={() => setZipSession(null)}
                  className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Fechar resumo
                </button>
              )}
            </div>
          </div>

          {zipSession.failedItems.length > 0 && (
            <div className="border-t border-slate-100 pt-2 space-y-1">
              <p className="text-xs font-semibold text-red-700">
                Relatório de falhas ({zipSession.failedItems.length}) — nenhuma miniatura substituiu arquivos
                indisponíveis:
              </p>
              <ul className="max-h-36 space-y-1 overflow-y-auto text-xs text-slate-700">
                {zipSession.failedItems.map((f, idx) => (
                  <li key={`${f.id}-${idx}`}>
                    <span className="font-medium">{f.name}</span> ({f.origin} · {f.accountEmail}): {f.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {loading ? (
        <p className="py-12 text-center text-sm text-slate-600">Carregando índice de mídias...</p>
      ) : items.length === 0 ? (
        <p className="rounded-lg border border-slate-200 bg-white p-8 text-center text-sm text-slate-600">
          Nenhuma mídia corresponde aos filtros atuais.
        </p>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {items.map((item) => {
            const isSelected = selectedIds.has(item.id);
            const previewBroken = failedPreviews.has(item.id);
            return (
              <article
                key={item.id}
                className={`flex flex-col overflow-hidden rounded-lg border bg-white ${
                  isSelected ? 'border-blue-700 ring-1 ring-blue-700' : 'border-slate-200'
                }`}
              >
                <div className="relative aspect-[4/3] bg-slate-100">
                  <button
                    type="button"
                    onClick={() => setActiveItem(item)}
                    aria-label={`Abrir detalhes de ${item.name}`}
                    className="block h-full w-full focus-visible:outline-2 focus-visible:outline-blue-700"
                  >
                    {item.mediaType === 'photo' && !previewBroken ? (
                      <img
                        src={`/api/media/${encodeURIComponent(item.id)}/preview`}
                        alt={item.name}
                        loading="lazy"
                        referrerPolicy="no-referrer"
                        onError={() =>
                          setFailedPreviews((prev) => new Set(prev).add(item.id))
                        }
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-4 text-center text-slate-600">
                        {item.mediaType === 'video' ? (
                          <Film className="h-7 w-7 text-slate-500" aria-hidden="true" />
                        ) : (
                          <ImageIcon className="h-7 w-7 text-slate-500" aria-hidden="true" />
                        )}
                        <span className="text-xs font-medium text-slate-700">
                          {item.mediaType === 'video'
                            ? 'Vídeo (abra para reproduzir sob demanda)'
                            : 'Prévia indisponível na origem'}
                        </span>
                      </div>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => toggleSelect(item.id)}
                    aria-label={isSelected ? `Desmarcar ${item.name}` : `Selecionar ${item.name}`}
                    className="absolute left-2 top-2 rounded bg-white/95 p-1 text-slate-800 shadow-sm hover:bg-white"
                  >
                    {isSelected ? (
                      <CheckSquare className="h-4 w-4 text-blue-700" aria-hidden="true" />
                    ) : (
                      <Square className="h-4 w-4 text-slate-600" aria-hidden="true" />
                    )}
                  </button>
                </div>

                <div className="flex flex-1 flex-col justify-between p-3.5 space-y-2">
                  <div className="space-y-1">
                    <button
                      type="button"
                      onClick={() => setActiveItem(item)}
                      className="block w-full truncate text-left text-sm font-medium text-slate-900 hover:underline"
                    >
                      {item.name}
                    </button>
                    <p className="text-xs text-slate-500 tabular-nums">
                      {item.origin === 'drive' ? 'Drive' : 'Takeout'} · {item.accountEmail} ·{' '}
                      {formatDatePt(item.takenAt || item.createdTime)} · {formatBytes(item.sizeBytes)}
                    </p>
                    {item.albumOrFolder && (
                      <p className="truncate text-xs text-slate-600">Álbum/Pasta: {item.albumOrFolder}</p>
                    )}
                    <p
                      className={`text-xs ${
                        item.adultStatus === 'possivel_conteudo_adulto'
                          ? 'font-semibold text-amber-800'
                          : item.adultStatus === 'falha_na_analise'
                            ? 'font-medium text-red-700'
                            : 'text-slate-600'
                      }`}
                    >
                      Conteúdo adulto: {ADULT_STATUS_LABELS[item.adultStatus]}
                      {item.adultScore !== null ? ` (${item.adultScore.toFixed(2)})` : ''}
                      {item.adultLowConfidence ? ' · confiança baixa' : ''}
                      {item.adultManualOverride ? ' · revisão manual protegida' : ''}
                    </p>
                    {item.mediaType === 'video' && item.adultTimestampsSec.length > 0 && (
                      <p className="text-xs text-amber-800 tabular-nums">
                        Tempos aprox.: {item.adultTimestampsSec.map(formatSecondsPt).join(', ')}
                      </p>
                    )}
                    {item.adultStatus === 'falha_na_analise' && item.adultError && (
                      <p className="truncate text-xs text-red-700" title={item.adultError}>
                        Motivo: {item.adultError}
                      </p>
                    )}
                    {(item.tags.length > 0 || item.people.length > 0) && (
                      <p className="truncate text-xs text-slate-500">
                        {[
                          ...item.people.map((p) => `Pessoa: ${p}`),
                          ...item.tags.map((t) => `#${t}`),
                        ].join(' · ')}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center justify-between border-t border-slate-100 pt-2">
                    <span className="text-xs text-slate-500">
                      {item.canDownload ? 'Original disponível' : 'Download bloqueado'}
                    </span>
                    <button
                      type="button"
                      disabled={!item.canDownload}
                      onClick={() => handleSingleDownload(item)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:underline disabled:cursor-not-allowed disabled:text-slate-400"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      Baixar original
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {total > pageSize && (
        <div className="flex items-center justify-between border-t border-slate-200 pt-4 text-sm tabular-nums">
          <span className="text-slate-600">
            Exibindo {offset + 1}–{Math.min(offset + items.length, total)} de {total}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - pageSize))}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 disabled:opacity-40"
            >
              Anterior
            </button>
            <button
              type="button"
              disabled={offset + pageSize >= total}
              onClick={() => setOffset(offset + pageSize)}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 disabled:opacity-40"
            >
              Próxima
            </button>
          </div>
        </div>
      )}

      {activeItem && (
        <MediaDetailModal
          item={activeItem}
          onClose={() => setActiveItem(null)}
          onDownload={() => handleSingleDownload(activeItem)}
          onReload={() => loadGallery(offset)}
        />
      )}
    </section>
  );
}

function MediaDetailModal({
  item,
  onClose,
  onDownload,
  onReload,
}: {
  item: MediaItemDTO;
  onClose: () => void;
  onDownload: () => void;
  onReload: () => Promise<void>;
}) {
  const [newTag, setNewTag] = useState('');
  const [newPerson, setNewPerson] = useState('');
  const [adultStatus, setAdultStatus] = useState<AdultStatus>(item.adultStatus);
  const [lowConf, setLowConf] = useState(item.adultLowConfidence);
  const [mediaError, setMediaError] = useState(false);

  useEffect(() => {
    setAdultStatus(item.adultStatus);
    setLowConf(item.adultLowConfidence);
    setMediaError(false);
  }, [item]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Detalhes de ${item.name}`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4"
    >
      <div className="grid max-h-[90vh] w-full max-w-5xl overflow-hidden rounded-lg border border-slate-200 bg-white lg:grid-cols-3">
        <div className="flex items-center justify-center bg-slate-950 p-4 lg:col-span-2">
          {mediaError ? (
            <p className="text-sm text-slate-300">
              Arquivo de origem indisponível para visualização direta.
            </p>
          ) : item.mediaType === 'video' ? (
            <video
              controls
              preload="metadata"
              onError={() => setMediaError(true)}
              src={`/api/media/${encodeURIComponent(item.id)}/preview?full=1`}
              className="max-h-[75vh] w-full"
            />
          ) : (
            <img
              src={`/api/media/${encodeURIComponent(item.id)}/preview?full=1`}
              alt={item.name}
              referrerPolicy="no-referrer"
              onError={() => setMediaError(true)}
              className="max-h-[75vh] max-w-full object-contain"
            />
          )}
        </div>

        <div className="flex flex-col justify-between overflow-y-auto p-5 space-y-5">
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <h2 className="font-display text-base font-semibold text-slate-900 break-all">
                {item.name}
              </h2>
              <button
                type="button"
                onClick={onClose}
                aria-label="Fechar detalhes"
                className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            <dl className="space-y-1.5 text-xs text-slate-600 tabular-nums">
              <div>
                <dt className="inline font-medium text-slate-800">Conta: </dt>
                <dd className="inline">{item.accountEmail}</dd>
              </div>
              <div>
                <dt className="inline font-medium text-slate-800">Origem: </dt>
                <dd className="inline">
                  {item.origin === 'drive' ? 'Google Drive API v3' : 'Google Takeout local'}
                </dd>
              </div>
              <div>
                <dt className="inline font-medium text-slate-800">Data da captura: </dt>
                <dd className="inline">{formatDatePt(item.takenAt || item.createdTime)}</dd>
              </div>
              <div>
                <dt className="inline font-medium text-slate-800">Álbum/Pasta: </dt>
                <dd className="inline">{item.albumOrFolder || 'Não informado'}</dd>
              </div>
              <div>
                <dt className="inline font-medium text-slate-800">Formato e tamanho: </dt>
                <dd className="inline">
                  {item.mimeType} · {formatBytes(item.sizeBytes)}
                </dd>
              </div>
              {item.origin === 'takeout' && (
                <div>
                  <dt className="inline font-medium text-slate-800">Metadados JSON: </dt>
                  <dd className="inline">
                    {item.metadataStatus === 'ok'
                      ? 'Correspondência inequívoca aplicada'
                      : item.metadataStatus === 'ambiguo'
                        ? 'Ambíguo (ignorado)'
                        : 'Sem JSON auxiliar'}
                  </dd>
                </div>
              )}
            </dl>

            <div className="space-y-2 border-t border-slate-100 pt-3">
              <h3 className="text-xs font-semibold text-slate-800">Etiquetas manuais</h3>
              {item.tags.length > 0 && (
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-700">
                  {item.tags.map((t) => (
                    <span key={t} className="inline-flex items-center gap-1">
                      #{t}
                      <button
                        type="button"
                        onClick={async () => {
                          await removeMediaTag(item.id, t);
                          await onReload();
                        }}
                        aria-label={`Remover etiqueta ${t}`}
                        className="text-slate-400 hover:text-red-700"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!newTag.trim()) return;
                  await addMediaTags([item.id], [newTag.trim()]);
                  setNewTag('');
                  await onReload();
                }}
                className="flex gap-2"
              >
                <input
                  type="text"
                  value={newTag}
                  onChange={(e) => setNewTag(e.target.value)}
                  placeholder="Adicionar etiqueta"
                  className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1 text-xs"
                />
                <button
                  type="submit"
                  className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Adicionar
                </button>
              </form>
            </div>

            <div className="space-y-2 border-t border-slate-100 pt-3">
              <h3 className="text-xs font-semibold text-slate-800">Pessoas (rótulos manuais)</h3>
              {item.people.length > 0 && (
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-700">
                  {item.people.map((p) => (
                    <span key={p} className="inline-flex items-center gap-1">
                      {p}
                      <button
                        type="button"
                        onClick={async () => {
                          await removeMediaPerson(item.id, p);
                          await onReload();
                        }}
                        aria-label={`Remover pessoa ${p}`}
                        className="text-slate-400 hover:text-red-700"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!newPerson.trim()) return;
                  await addMediaPeople([item.id], [newPerson.trim()]);
                  setNewPerson('');
                  await onReload();
                }}
                className="flex gap-2"
              >
                <input
                  type="text"
                  value={newPerson}
                  onChange={(e) => setNewPerson(e.target.value)}
                  placeholder="Nome da pessoa"
                  className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1 text-xs"
                />
                <button
                  type="submit"
                  className="rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Marcar
                </button>
              </form>
            </div>

            <div className="space-y-2 border-t border-slate-100 pt-3">
              <h3 className="text-xs font-semibold text-slate-800">
                Detecção automática e revisão manual (não oculta nem apaga)
              </h3>
              <dl className="space-y-1 rounded border border-slate-200 bg-slate-50 p-2.5 text-xs text-slate-700 tabular-nums">
                <div>
                  <dt className="inline font-medium text-slate-900">Estado atual: </dt>
                  <dd className="inline">
                    {ADULT_STATUS_LABELS[item.adultStatus]}
                    {item.adultManualOverride ? ' (revisão manual protegida)' : ''}
                  </dd>
                </div>
                {item.adultScore !== null && (
                  <div>
                    <dt className="inline font-medium text-slate-900">Pontuação máxima: </dt>
                    <dd className="inline">{item.adultScore.toFixed(4)}</dd>
                  </div>
                )}
                {item.adultModelVersion && (
                  <div>
                    <dt className="inline font-medium text-slate-900">Modelo local: </dt>
                    <dd className="inline">{item.adultModelVersion}</dd>
                  </div>
                )}
                {item.adultAnalyzedAt && (
                  <div>
                    <dt className="inline font-medium text-slate-900">Data da análise: </dt>
                    <dd className="inline">{new Date(item.adultAnalyzedAt).toLocaleString('pt-BR')}</dd>
                  </div>
                )}
                {item.mediaType === 'video' && item.adultTimestampsSec.length > 0 && (
                  <div>
                    <dt className="inline font-medium text-slate-900">Tempos aproximados: </dt>
                    <dd className="inline">{item.adultTimestampsSec.map(formatSecondsPt).join(', ')}</dd>
                  </div>
                )}
                {item.adultError && (
                  <div className="text-red-700">
                    <dt className="inline font-medium">Falha na análise: </dt>
                    <dd className="inline break-words">{item.adultError}</dd>
                  </div>
                )}
              </dl>
              <select
                value={adultStatus}
                onChange={(e) => setAdultStatus(e.target.value as AdultStatus)}
                className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900"
              >
                <option value="revisado_manualmente">Revisado manualmente</option>
                <option value="possivel_conteudo_adulto">Possível conteúdo adulto</option>
                <option value="sem_sinal_detectado">Sem sinal detectado</option>
                <option value="nao_sinalizado">Não sinalizado</option>
                <option value="nao_analisado">Redefinir (Não analisado)</option>
              </select>
              <label className="flex items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  checked={lowConf}
                  onChange={(e) => setLowConf(e.target.checked)}
                />
                Marcar confiança baixa
              </label>
              <p className="text-[11px] text-slate-500">
                Salvar uma revisão manual bloqueia sobrescrita automática futura até que seja redefinida para Não
                analisado.
              </p>
              <button
                type="button"
                onClick={async () => {
                  await updateMediaAdultStatus([item.id], adultStatus, lowConf);
                  await onReload();
                }}
                className="rounded border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-100"
              >
                Salvar revisão manual
              </button>
            </div>
          </div>

          <div className="border-t border-slate-200 pt-4">
            <button
              type="button"
              disabled={!item.canDownload}
              onClick={onDownload}
              className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-300"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              {item.canDownload ? 'Baixar arquivo original' : 'Download bloqueado na origem'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
