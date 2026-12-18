import { RefreshCw } from 'lucide-react';
import type { AppView } from '../types';

interface TopBarProps {
  activeView: AppView;
  onNavigate: (view: AppView) => void;
  accountCount: number;
  maxAccounts: number;
  onConnectAccount: () => void;
  onTriggerUpdate: () => void;
  updating: boolean;
}

export function TopBar({
  activeView,
  onNavigate,
  accountCount,
  maxAccounts,
  onConnectAccount,
  onTriggerUpdate,
  updating,
}: TopBarProps) {
  const navItems: Array<{ id: AppView; label: string }> = [
    { id: 'galeria', label: 'Galeria' },
    { id: 'contas', label: `Contas (${accountCount}/${maxAccounts})` },
    { id: 'takeout', label: 'Importar Takeout' },
    { id: 'configuracao', label: 'Configuração e Aceite' },
  ];

  return (
    <header className="border-b border-slate-200 bg-white">
      <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-3 sm:px-6 lg:flex-nowrap lg:gap-8">
        <button
          type="button"
          onClick={() => onNavigate('galeria')}
          className="font-display text-lg font-semibold tracking-tight text-slate-900 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700"
        >
          Hub de Mídia
        </button>

        <div className="flex items-center gap-2 shrink-0 lg:order-3">
          <button
            type="button"
            disabled={updating}
            onClick={onTriggerUpdate}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs sm:text-sm font-medium text-slate-800 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${updating ? 'animate-spin' : ''}`} aria-hidden="true" />
            {updating ? 'Atualizando...' : 'Atualizar aplicativo'}
          </button>
          <button
            type="button"
            onClick={onConnectAccount}
            className="rounded-md bg-slate-900 px-3.5 sm:px-4 py-2 text-xs sm:text-sm font-medium text-white transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700"
          >
            Conectar conta
          </button>
        </div>

        <nav
          aria-label="Navegação principal"
          className="flex w-full flex-wrap items-center gap-x-5 gap-y-1.5 text-sm font-medium lg:order-2 lg:w-auto lg:flex-nowrap"
        >
          {navItems.map((item) => {
            const isActive = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onNavigate(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`border-b-2 py-1.5 whitespace-nowrap shrink-0 tabular-nums focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-700 ${
                  isActive
                    ? 'border-slate-900 text-slate-900'
                    : 'border-transparent text-slate-600 hover:text-slate-900'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>
      </div>
    </header>
  );
}
