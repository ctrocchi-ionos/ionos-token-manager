import type { DriftItem } from '@/api/client';
import { timeUntil } from '@/lib/utils';
import { AlertTriangle, ShieldCheck, Info } from 'lucide-react';

interface DriftListProps {
  items: DriftItem[];
  lastSyncAt: string | null;
  checking: boolean;
  /** The drift item being resolved, if any: all buttons wait for it. */
  busyId: string | null;
  readOnly?: boolean;
  onResolve: (item: DriftItem, action: 'accept' | 'reapply') => void;
}

function acceptLabel(item: DriftItem): string {
  return item.kind === 'group-name' ? 'Keep name' : 'Accept IONOS';
}

function reapplyLabel(item: DriftItem): string {
  return item.kind === 'group-name' ? 'Rename to tm-…' : 'Re-apply tool settings';
}

/** Differences between IONOS and the tool, from the last sync check. */
export default function DriftList({ items, lastSyncAt, checking, busyId, readOnly, onResolve }: DriftListProps) {
  const checked = checking ? 'checking now…' : lastSyncAt ? `checked ${timeUntil(lastSyncAt)}` : 'never checked';

  if (items.length === 0) {
    return (
      <p className="flex items-center gap-1.5 text-sm text-gray-600">
        {lastSyncAt && <ShieldCheck className="w-4 h-4 text-green-600" />}
        Differences with IONOS: {lastSyncAt ? 'none' : 'unknown'} <span className="text-gray-400">({checked})</span>
      </p>
    );
  }

  return (
    <div className="space-y-2">
      <p className="text-sm text-gray-600">
        Differences with IONOS: {items.length} <span className="text-gray-400">({checked})</span>
      </p>
      <ul className="space-y-2">
        {items.map((item) => {
          // 'password' is information only: there is nothing to accept or re-apply
          const info = item.kind === 'password';
          const showButtons = !readOnly && !info;
          return (
            <li
              key={item.id}
              className={`flex flex-wrap items-start gap-3 p-3 rounded-lg border text-sm ${
                info ? 'border-gray-200 bg-gray-50' : 'border-amber-200 bg-amber-50'
              }`}
            >
              {info ? (
                <Info className="w-4 h-4 text-gray-500 flex-shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
              )}
              <p className={`flex-1 min-w-[240px] ${info ? 'text-gray-700' : 'text-amber-900'}`}>{item.message}</p>
              {showButtons && (
                <div className="flex gap-2">
                  {item.canAccept && (
                    <button
                      onClick={() => onResolve(item, 'accept')}
                      disabled={busyId !== null}
                      className="px-3 py-1 text-xs font-medium text-gray-700 bg-white border border-gray-300 hover:bg-gray-50 rounded-lg disabled:opacity-50"
                    >
                      {acceptLabel(item)}
                    </button>
                  )}
                  {item.canReapply && (
                    <button
                      onClick={() => onResolve(item, 'reapply')}
                      disabled={busyId !== null}
                      className="px-3 py-1 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50"
                    >
                      {reapplyLabel(item)}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
