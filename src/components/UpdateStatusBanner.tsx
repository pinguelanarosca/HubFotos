import { RefreshCw, CheckCircle2, AlertTriangle, XCircle } from 'lucide-react';
import type { UpdateStatusDTO } from '../types';

interface UpdateStatusBannerProps {
  status: UpdateStatusDTO;
  reconnecting: boolean;
  onDismiss: () => void;
}

const PHASE_LABELS: Record<UpdateStatusDTO['phase'], string> = {
  idle: 'Pronto',
  checking: 'Consultando GitHub (main)',
  up_to_date: 'Versão atualizada',
  conflict: 'Conflito com alterações locais',
  downloading: 'Baixando commit exato',
  installing: 'Instalando dependências',
  building: 'Gerando build em área separada',
  swapping: 'Trocando versão ativa',
  restarting: 'Reiniciando serviço',
  verifying: 'Verificando saúde do serviço',
  completed: 'Atualização concluída',
  rolling_back: 'Executando rollback automático',
  rolled_back: 'Rollback concluído',
  failed: 'Falha na atualização',
};

export function UpdateStatusBanner({
  status,
  reconnecting,
  onDismiss,
}: UpdateStatusBannerProps) {
  const isError =
    status.phase === 'failed' || status.phase === 'rolled_back' || status.phase === 'conflict';
  const isSuccess = status.phase === 'completed' || status.phase === 'up_to_date';

  const containerStyle = isError
    ? 'border-red-300 bg-red-50 text-red-950'
    : isSuccess
      ? 'border-emerald-300 bg-emerald-50 text-emerald-950'
      : 'border-slate-300 bg-white text-slate-900';

  return (
    <section
      aria-live="polite"
      className={`mb-6 rounded-lg border p-4 text-sm space-y-3 ${containerStyle}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          {status.inProgress || reconnecting ? (
            <RefreshCw className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-slate-700" aria-hidden="true" />
          ) : isError ? (
            status.phase === 'conflict' ? (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-700" aria-hidden="true" />
            ) : (
              <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-700" aria-hidden="true" />
            )
          ) : (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
          )}

          <div className="space-y-1 min-w-0">
            <p className="font-semibold">
              {reconnecting ? 'Reiniciando serviço e aguardando verificação...' : PHASE_LABELS[status.phase]}
            </p>
            <p className="text-xs leading-relaxed">
              {reconnecting
                ? 'O serviço está reiniciando com o novo código; reconectando automaticamente para confirmar a saúde e o commit ativo.'
                : status.message}
            </p>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] opacity-80">
              <span>Instalado: {status.installedCommit ? status.installedCommit.slice(0, 7) : 'não rastreado'}</span>
              {status.remoteCommit && <span>Remoto (main): {status.remoteCommit.slice(0, 7)}</span>}
              {status.previousCommit && status.previousCommit !== status.installedCommit && (
                <span>Anterior: {status.previousCommit.slice(0, 7)}</span>
              )}
            </div>
          </div>
        </div>

        {!status.inProgress && !reconnecting && (
          <button
            type="button"
            onClick={onDismiss}
            className="rounded px-2 py-1 text-xs font-medium underline underline-offset-2 hover:opacity-80 shrink-0"
          >
            Fechar
          </button>
        )}
      </div>

      {status.error && (
        <p className="rounded border border-red-200 bg-white/80 px-3 py-2 text-xs text-red-900 break-words">
          {status.error}
        </p>
      )}

      {status.conflictFiles.length > 0 && (
        <div className="rounded border border-red-200 bg-white/80 px-3 py-2 text-xs space-y-1">
          <p className="font-medium text-red-900">Arquivos locais preservados (não sobrescritos):</p>
          <ul className="list-disc pl-4 font-mono text-[11px] text-red-800">
            {status.conflictFiles.map((file) => (
              <li key={file}>{file}</li>
            ))}
          </ul>
        </div>
      )}

      {status.logs.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer font-medium opacity-80 hover:opacity-100">
            Registro detalhado ({status.logs.length} etapa(s))
          </summary>
          <pre className="mt-2 max-h-40 overflow-y-auto rounded border border-slate-200 bg-slate-950 p-2.5 font-mono text-[11px] leading-relaxed text-slate-100 whitespace-pre-wrap break-all">
            {status.logs.join('\n')}
          </pre>
        </details>
      )}
    </section>
  );
}
