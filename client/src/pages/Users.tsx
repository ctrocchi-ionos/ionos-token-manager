import { useEffect, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { listUsers, listTemplates, syncAllUsers, downloadFromApi, type ManagedUserRow } from '@/api/client';
import { useAccounts } from '@/lib/account-context';
import { cn, statusColor, formatDate, expiryTone, expiryToneClass } from '@/lib/utils';
import { toast } from 'sonner';
import { Plus, Search, RefreshCw, Download, Users as UsersIcon, ShieldCheck } from 'lucide-react';

const STATUS_FILTERS = [
  { key: 'active', label: 'Active' },
  { key: 'deleted', label: 'Deleted' },
  { key: 'error', label: 'Error' },
  { key: 'all', label: 'All' },
] as const;

const PAGE_SIZE = 50;

/** The soonest expiry of the user's active DCD tokens. */
function nextExpiry(u: ManagedUserRow): string | null {
  const dates = u.credentials.filter((c) => c.kind === 'dcd_token' && c.status === 'active' && c.expiresAt).map((c) => c.expiresAt as string);
  return dates.sort()[0] ?? null;
}

export default function Users() {
  const queryClient = useQueryClient();
  const { current } = useAccounts();
  const [status, setStatus] = useState<(typeof STATUS_FILTERS)[number]['key']>('active');
  const [search, setSearch] = useState('');
  const [drift, setDrift] = useState(false);
  const [expiring, setExpiring] = useState(false);
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [current?.id]);

  const { data: resp, isLoading, error } = useQuery({
    queryKey: ['users', status, search, drift, expiring, page],
    queryFn: () => listUsers({ status, search: search || undefined, drift, expiring: expiring ? 30 : undefined, page, limit: PAGE_SIZE }),
    refetchInterval: 30000,
  });

  const { data: presetsResp } = useQuery({ queryKey: ['templates'], queryFn: () => listTemplates(), staleTime: 60_000 });
  const presetName = (id: string | null) => (id ? presetsResp?.data?.find((p) => p.id === id)?.name ?? null : null);

  const checkAll = useMutation({
    mutationFn: syncAllUsers,
    onSuccess: (r) => {
      queryClient.invalidateQueries({ queryKey: ['users'] });
      queryClient.invalidateQueries({ queryKey: ['userStats'] });
      const d = r.data;
      toast.success(d ? `Checked ${d.checked} user(s); ${d.withDrift} with drift` : 'Check done');
    },
    onError: (err) => toast.error(`Check failed: ${err.message}`),
  });

  const users = resp?.data?.items ?? [];
  const total = resp?.data?.total ?? 0;
  const totalPages = Math.ceil(total / PAGE_SIZE);
  const filtered = status !== 'active' || search !== '' || drift || expiring;
  // A page past the end (after a filter change or a delete): go to the last one
  useEffect(() => {
    if (resp && page > Math.max(1, totalPages)) setPage(Math.max(1, totalPages));
  }, [resp, page, totalPages]);

  const handleExport = () =>
    downloadFromApi('/users/export', 'users.csv').catch((err: Error) => toast.error(`Export failed: ${err.message}`));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-gray-900">Users</h1>
        <Link
          to="/users/new"
          className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors text-sm font-medium"
        >
          <Plus className="w-4 h-4" />
          Create user
        </Link>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative flex-1 min-w-[200px] max-w-md">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
          <input
            type="text"
            placeholder="Search users..."
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1); }}
            className="w-full pl-9 pr-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
          />
        </div>

        <div className="flex gap-1 bg-gray-100 rounded-lg p-0.5">
          {STATUS_FILTERS.map((f) => (
            <button
              key={f.key}
              onClick={() => { setStatus(f.key); setPage(1); }}
              className={cn(
                'px-3 py-1.5 text-xs font-medium rounded-md transition-colors',
                status === f.key ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700',
              )}
            >
              {f.label}
            </button>
          ))}
        </div>

        <label className="flex items-center gap-1.5 text-xs text-gray-600">
          <input type="checkbox" checked={drift} onChange={(e) => { setDrift(e.target.checked); setPage(1); }} />
          Has drift
        </label>
        <label className="flex items-center gap-1.5 text-xs text-gray-600">
          <input type="checkbox" checked={expiring} onChange={(e) => { setExpiring(e.target.checked); setPage(1); }} />
          Token expires in 30 days
        </label>

        <div className="flex gap-2 ml-auto">
          <button
            onClick={() => checkAll.mutate()}
            disabled={checkAll.isPending}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-lg transition-colors disabled:opacity-50"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', checkAll.isPending && 'animate-spin')} />
            {checkAll.isPending ? 'Checking…' : 'Check all'}
          </button>
          <button
            onClick={handleExport}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-gray-600 bg-gray-100 hover:bg-gray-200 rounded-lg transition-colors"
          >
            <Download className="w-3.5 h-3.5" />
            Export CSV
          </button>
        </div>
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-12">
          <RefreshCw className="w-5 h-5 animate-spin text-gray-400" />
          <span className="ml-2 text-gray-500">Loading users...</span>
        </div>
      ) : error && !resp ? (
        <div className="bg-white border border-red-200 text-red-700 rounded-xl p-4 text-sm">{(error as Error).message}</div>
      ) : users.length === 0 && filtered ? (
        <div className="text-center py-12 bg-white rounded-xl border border-gray-200">
          <p className="text-sm text-gray-500">No users match this filter.</p>
        </div>
      ) : users.length === 0 ? (
        <div className="text-center py-12 bg-white rounded-xl border border-gray-200">
          <UsersIcon className="w-12 h-12 text-gray-300 mx-auto mb-3" />
          <h3 className="text-lg font-medium text-gray-900 mb-1">No users yet</h3>
          <p className="text-sm text-gray-500 mb-4">Create a user with its own rights, or adopt one on the Account page.</p>
          <Link
            to="/users/new"
            className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 text-sm font-medium"
          >
            <Plus className="w-4 h-4" />
            Create user
          </Link>
        </div>
      ) : (
        <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-200">
                <th className="text-left px-4 py-3 font-medium text-gray-500">Name</th>
                <th className="text-left px-4 py-3 font-medium text-gray-500">Preset</th>
                <th className="text-left px-4 py-3 font-medium text-gray-500">DCD tokens</th>
                <th className="text-left px-4 py-3 font-medium text-gray-500">S3 keys</th>
                <th className="text-left px-4 py-3 font-medium text-gray-500">Next expiry</th>
                <th className="text-left px-4 py-3 font-medium text-gray-500">Drift</th>
                <th className="text-left px-4 py-3 font-medium text-gray-500">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {users.map((u) => {
                const tokens = u.credentials.filter((c) => c.kind === 'dcd_token' && c.status === 'active').length;
                const keys = u.credentials.filter((c) => c.kind === 's3_key' && (c.status === 'active' || c.status === 'paused')).length;
                const expiry = nextExpiry(u);
                return (
                  <tr key={u.id} className="hover:bg-gray-50 transition-colors">
                    <td className="px-4 py-3">
                      <Link to={`/users/${u.id}`} className="font-medium text-blue-600 hover:underline">{u.name}</Link>
                      <p className="text-xs text-gray-400 truncate max-w-[260px]">{u.email}</p>
                    </td>
                    <td className="px-4 py-3 text-gray-600">{presetName(u.presetId) ?? 'Custom'}</td>
                    <td className="px-4 py-3 text-gray-600">{tokens}</td>
                    <td className="px-4 py-3 text-gray-600">{keys}</td>
                    <td className="px-4 py-3">
                      {expiry ? (
                        <span className={cn('inline-block px-2 py-0.5 rounded text-xs', expiryToneClass(expiryTone(expiry)))}>{formatDate(expiry)}</span>
                      ) : (
                        <span className="text-gray-400">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {u.driftCount > 0 ? (
                        <span className="inline-block px-2 py-0.5 rounded text-xs font-medium text-amber-700 bg-amber-100">
                          {u.driftCount} {u.driftCount === 1 ? 'difference' : 'differences'}
                        </span>
                      ) : u.lastSyncAt ? (
                        <span className="inline-flex items-center gap-1 text-xs text-green-700"><ShieldCheck className="w-3.5 h-3.5" />OK</span>
                      ) : (
                        <span className="text-xs text-gray-400">Not checked</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <span className={cn('inline-block px-2 py-0.5 rounded text-xs font-medium capitalize', statusColor(u.status))}>{u.status}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-sm text-gray-500">
          <span>Page {page} of {totalPages} ({total} users)</span>
          <div className="flex gap-2">
            <button onClick={() => setPage(page - 1)} disabled={page <= 1} className="px-3 py-1 border rounded hover:bg-gray-50 disabled:opacity-50">Previous</button>
            <button onClick={() => setPage(page + 1)} disabled={page >= totalPages} className="px-3 py-1 border rounded hover:bg-gray-50 disabled:opacity-50">Next</button>
          </div>
        </div>
      )}
    </div>
  );
}
