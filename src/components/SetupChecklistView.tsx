import { useEffect, useState } from 'react';
import { Copy, Check } from 'lucide-react';
import { fetchHomologationChecklist, saveHomologationItem } from '../lib/api';
import type { EnvironmentInfo, HomologationItemDTO } from '../types';

interface SetupChecklistViewProps {
  envInfo: EnvironmentInfo | null;
  updateStatus: import('../types').UpdateStatusDTO | null;
  onTriggerUpdate: () => void;
  updating: boolean;
}

const HOMOLOGATION_STEPS: Array<{ key: string; title: string; detail: string }> = [
  {
    key: '01_tela_vazia',
    title: '1. Validar tela vazia real sem dados fictícios',
    detail:
      'Confirmar que, antes de conectar contas ou importar Takeout, a galeria exibe apenas texto e estado vazio real.',
  },
  {
    key: '02_conectar_conta_1',
    title: '2. Conectar Conta Google #1 via OAuth 2.0 oficial',
    detail:
      'Validar seletor de conta, consentimento real, identificação por sub, exibição de e-mail e estado "Conectada" após resposta da Drive API v3.',
  },
  {
    key: '03_conectar_conta_2_troca',
    title: '3. Conectar Conta Google #2 e testar isolamento entre contas',
    detail:
      'Conectar segunda conta real, verificar separação de credenciais/tokens e testar troca de filtro por conta sem desconectar a primeira.',
  },
  {
    key: '04_falha_reconexao',
    title: '4. Simular falha/revogação e testar reconexão e desconexão isolada',
    detail:
      'Negar consentimento ou revogar acesso no Google Account, confirmar estado distinto ("Consentimento negado" / "Token expirado") e reconectar sem afetar outras contas.',
  },
  {
    key: '05_paginacao_pastas',
    title: '5. Sincronização paginada do Drive e filtro de pastas selecionadas',
    detail:
      'Sincronizar conta com múltiplas páginas (>200 itens) ou pastas selecionadas; conferir que nenhum arquivo foi alterado na origem.',
  },
  {
    key: '06_takeout_fluxo_idempotente',
    title: '6. Importar Google Takeout (ZIP ou pasta) em fluxo e repetir sem duplicar',
    detail:
      'Importar lote vinculado a uma conta, verificar datas/álbuns via JSON auxiliar, conferir relatório de ignorados/sem metadados e reimportar confirmando zero duplicatas.',
  },
  {
    key: '07_filtros_anotacoes',
    title: '7. Testar análise automática local de conteúdo adulto e revisão manual',
    detail:
      'Executar lote em foto, vídeo e caso de falha; conferir estados distintos, tempos aproximados em vídeo, filtro sem marcação manual, persistência pós-reinício e prioridade da revisão manual.',
  },
  {
    key: '08_download_individual_e_zip',
    title: '8. Testar download individual e ZIP em fluxo (progresso, cancelamento e falhas)',
    detail:
      'Baixar original preservando formato, testar seleção múltipla com colisão de nomes, testar cancelamento e testar arquivo Takeout ausente para conferir relatório de falhas.',
  },
];

export function SetupChecklistView({
  envInfo,
  updateStatus,
  onTriggerUpdate,
  updating,
}: SetupChecklistViewProps) {
  const [checklist, setChecklist] = useState<Record<string, HomologationItemDTO>>({});
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const res = await fetchHomologationChecklist();
        const map: Record<string, HomologationItemDTO> = {};
        for (const item of res.items) {
          map[item.itemKey] = item;
        }
        setChecklist(map);
      } catch {
        // ignore
      }
    })();
  }, []);

  const handleToggle = async (key: string, checked: boolean, notes: string) => {
    const saved = await saveHomologationItem(key, checked, notes);
    setChecklist((prev) => ({ ...prev, [key]: saved }));
  };

  const handleCopyRedirect = async () => {
    const target = envInfo?.redirectUri || 'http://localhost:42020/oauth/google/callback';
    await navigator.clipboard.writeText(target);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <section className="space-y-8">
      <div className="border-b border-slate-200 pb-6">
        <div className="max-w-3xl space-y-2">
          <h1 className="font-display text-2xl font-semibold tracking-tight text-slate-900">
            Configuração Ubuntu, Google Cloud e Checklist de Homologação
          </h1>
          <p className="text-sm leading-relaxed text-slate-600">
            Diagnóstico real do ambiente em execução, instruções para configurar até 9 contas Google como testadoras e
            separação transparente entre o que está implementado, testado de forma isolada e pendente de homologação real.
          </p>
        </div>
      </div>

      <div className="rounded-lg border border-slate-200 bg-white p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-display text-base font-semibold text-slate-900">
            Estado do ambiente atual e atualização
          </h2>
          <button
            type="button"
            disabled={updating}
            onClick={onTriggerUpdate}
            className="rounded-md border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap"
          >
            {updating ? 'Atualizando...' : 'Atualizar aplicativo'}
          </button>
        </div>

        <dl className="grid gap-3 text-sm sm:grid-cols-3">
          <div className="rounded border border-slate-200 p-3 space-y-1">
            <dt className="text-xs font-medium text-slate-500">Credenciais Google OAuth</dt>
            <dd className="font-medium text-slate-900">
              {envInfo?.oauthConfigured
                ? `Configurado (${envInfo.hasClientSecret ? 'Client ID + Secret' : 'PKCE público'})`
                : 'Configuração ausente (GOOGLE_CLIENT_ID não definido)'}
            </dd>
          </div>
          <div className="rounded border border-slate-200 p-3 space-y-1">
            <dt className="text-xs font-medium text-slate-500">Banco SQLite persistente</dt>
            <dd className="font-mono text-xs text-slate-900 break-all">
              {envInfo?.dbPath || './data/hub-midia.sqlite'}
            </dd>
          </div>
          <div className="rounded border border-slate-200 p-3 space-y-1">
            <dt className="text-xs font-medium text-slate-500">Versão instalada (main)</dt>
            <dd className="font-mono text-xs text-slate-900 break-all">
              {(updateStatus?.installedCommit || envInfo?.installedCommit)
                ? (updateStatus?.installedCommit || envInfo?.installedCommit)!.slice(0, 12)
                : 'Sem repositório .git local'}
            </dd>
          </div>
        </dl>

        <div className="space-y-1.5">
          <p className="text-xs font-medium text-slate-700">
            URI de redirecionamento autorizado para cadastrar exatamente no Google Cloud Console:
          </p>
          <div className="flex items-center gap-2">
            <code className="flex-1 rounded border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-900 break-all">
              {envInfo?.redirectUri || 'http://localhost:42020/oauth/google/callback'}
            </code>
            <button
              type="button"
              onClick={handleCopyRedirect}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-700" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? 'Copiado' : 'Copiar URI'}
            </button>
          </div>
          <p className="text-xs text-slate-500">
            No Ubuntu local, o aplicativo escuta exclusivamente em{' '}
            <code className="text-slate-700">http://localhost:42020</code> e o callback exato a cadastrar no Google Cloud
            Console é <code className="text-slate-700">http://localhost:42020/oauth/google/callback</code>. Se a porta{' '}
            <code className="text-slate-700">42020</code> estiver ocupada, o serviço encerra sem escolher outra porta
            silenciosamente.
          </p>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-2">
          <h2 className="font-display text-sm font-semibold text-slate-900">Implementado</h2>
          <ul className="list-disc pl-4 space-y-1 text-xs leading-relaxed text-slate-600">
            <li>Google OAuth 2.0 com PKCE + state/nonce por conta (até 9 contas por sub) e callback /oauth/google/callback.</li>
            <li>Drive API v3 somente leitura, paginação, filtro por pastas e respeito a canDownload.</li>
            <li>Importação local em fluxo de pastas e ZIPs do Google Takeout com proteção Zip-Slip/Zip-Bomb e JSON auxiliar inequívoco.</li>
            <li>Detecção automática local de nudez em CPU (NudeNet 320n ONNX + ffmpeg/ffprobe) em lote com pausa, cancelamento, retomada pós-reinício e prioridade de revisão manual.</li>
            <li>Atualização segura via botão "Atualizar aplicativo" com build separado, reinício automático, verificação e rollback sem sudo.</li>
          </ul>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-2">
          <h2 className="font-display text-sm font-semibold text-slate-900">Testado (isolado)</h2>
          <ul className="list-disc pl-4 space-y-1 text-xs leading-relaxed text-slate-600">
            <li>Suíte automatizada via node:test isolada do banco de produção.</li>
            <li>Regras de SQLite, PKCE/state, consultas Drive, importação Takeout e download ZIP com relatório de falhas.</li>
            <li>Inferência real ONNX + ffmpeg em CPU no Ubuntu (foto, vídeo e caso de falha), preservação da revisão manual e persistência pós-reinício.</li>
            <li>Porta estrita 42020 (erro explícito se ocupada) e atualizador (versão atualizada, conflito local, concorrência, reinício saudável e rollback com preservação de dados).</li>
          </ul>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-2">
          <h2 className="font-display text-sm font-semibold text-slate-900">
            Pendente de configuração / homologação
          </h2>
          <ul className="list-disc pl-4 space-y-1 text-xs leading-relaxed text-slate-600">
            <li>Cadastro do Client ID / Client Secret, callback http://localhost:42020/oauth/google/callback e das 9 contas como Test Users no Google Cloud Console.</li>
            <li>Execução real do fluxo OAuth, paginação do Drive e downloads com ao menos 2 contas Google reais no Ubuntu.</li>
            <li>Agrupamento facial automático local (permanece manual; nenhuma biometria é enviada pela internet).</li>
          </ul>
        </div>
      </div>

      <div className="rounded-lg border border-slate-200 bg-white p-6 space-y-4">
        <h2 className="font-display text-base font-semibold text-slate-900">
          Como configurar no Ubuntu (porta 42020, sem sudo) e cadastrar as 9 contas como testadoras
        </h2>
        <ol className="list-decimal pl-5 space-y-2 text-xs leading-relaxed text-slate-700">
          <li>
            No Google Cloud Console, crie ou selecione um projeto pessoal e ative a{' '}
            <strong>Google Drive API</strong> (não ative nem solicite escopos da Photos Library API).
          </li>
          <li>
            Em <strong>Tela de permissão OAuth (OAuth consent screen)</strong>, selecione <strong>External</strong> e
            mantenha o status em <strong>Testing</strong>. Na seção <strong>Test users</strong>, adicione exatamente os
            e-mails das até 9 contas Google que você utilizará.
          </li>
          <li>
            Em <strong>Credenciais &gt; Criar credenciais &gt; ID do cliente OAuth</strong> (Aplicativo da Web),
            adicione exatamente{' '}
            <code className="text-slate-900">http://localhost:42020/oauth/google/callback</code> em{' '}
            <em>URIs de redirecionamento autorizados</em>.
          </li>
          <li>
            No seu Ubuntu, clone <code className="text-slate-900">https://github.com/pinguelanarosca/HubFotos.git</code>,
            copie <code className="text-slate-900">.env.example</code> para{' '}
            <code className="text-slate-900">.env</code> e preencha{' '}
            <code className="text-slate-900">GOOGLE_CLIENT_ID</code> e{' '}
            <code className="text-slate-900">GOOGLE_CLIENT_SECRET</code> (o padrão já usa{' '}
            <code className="text-slate-900">HOST=127.0.0.1</code> e{' '}
            <code className="text-slate-900">PORT=42020</code>).
          </li>
          <li>
            Execute <code className="text-slate-900">npm install &amp;&amp; npm run build</code> e depois{' '}
            <code className="text-slate-900">bash scripts/install-ubuntu-service.sh</code> (ou{' '}
            <code className="text-slate-900">npm start</code>) com Node.js 22+ e acesse{' '}
            <code className="text-slate-900">http://localhost:42020</code>.
          </li>
        </ol>
      </div>

      <div className="rounded-lg border border-slate-200 bg-white p-6 space-y-4">
        <div className="space-y-1">
          <h2 className="font-display text-base font-semibold text-slate-900">
            Checklist de homologação (mínimo 2 contas Google reais)
          </h2>
          <p className="text-xs text-slate-600">
            O progresso abaixo é salvo no banco SQLite local para acompanhar sua validação no Ubuntu.
          </p>
        </div>

        <div className="divide-y divide-slate-200 border-t border-slate-200">
          {HOMOLOGATION_STEPS.map((step) => {
            const state = checklist[step.key];
            const checked = state?.checked ?? false;
            const notes = state?.notes ?? '';
            return (
              <div key={step.key} className="py-4 space-y-2">
                <label className="flex cursor-pointer items-start gap-3">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => handleToggle(step.key, e.target.checked, notes)}
                    className="mt-0.5 h-4 w-4"
                  />
                  <div className="space-y-0.5">
                    <span className="text-sm font-medium text-slate-900">{step.title}</span>
                    <p className="text-xs text-slate-600">{step.detail}</p>
                  </div>
                </label>
                <div className="pl-7">
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => {
                      const val = e.target.value;
                      setChecklist((prev) => ({
                        ...prev,
                        [step.key]: {
                          itemKey: step.key,
                          checked,
                          notes: val,
                          updatedAt: prev[step.key]?.updatedAt ?? null,
                        },
                      }));
                    }}
                    onBlur={(e) => handleToggle(step.key, checked, e.target.value)}
                    placeholder="Observações da homologação (ex.: contas testadas, data)..."
                    className="w-full rounded border border-slate-200 px-2.5 py-1.5 text-xs text-slate-800 focus:border-blue-700 focus:outline-none"
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
