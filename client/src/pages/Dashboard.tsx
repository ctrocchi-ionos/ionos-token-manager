import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { getUserStats, listUsers, type ManagedUserRow } from '@/api/client';
import { cn, formatDate, expiryTone, expiryToneClass } from '@/lib/utils';
import { Plus, Users, Key, AlertTriangle, HardDrive, GitCompare, RefreshCw } from 'lucide-react';

interface ExpiringItem {
  credId: string;
  label: string;
  userId: string;
  userName: string;
  expiresAt: string;
}

/** Active DCD tokens that expire within 30 days, soonest first. */
function expiringItems(users: ManagedUserRow[]): ExpiringItem[] {
  const limit = Date.now() + 30 * 86_400_000;
  return users
    .flatMap((u) => u.credentials
      .filter((c) => c.kind === 'dcd_token' && c.status === 'active' && c.expiresAt && new Date(c.expiresAt).getTime() <= limit)
      .map((c) => ({ credId: c.id, label: c.label || 'DCD token', userId: u.id, userName: u.name, expiresAt: c.expiresAt as string })))
    .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
}

export default function Dashboard() {
  const { data: statsResp } = useQuery({
    queryKey: ['userStats'],
    queryFn: () => getUserStats(),
    refetchInterval: 30000,
  });

  const { data: expiringResp, isLoading } = useQuery({
    queryKey: ['users', 'expiring'],
    queryFn: () => listUsers({ status: 'active', expiring: 30, limit: 500 }),
    refetchInterval: 30000,
  });

  const stats = statsResp?.data;
  const expiring = expiringItems(expiringResp?.data?.items ?? []);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-gray-900">Dashboard</h1>
        <Link
          to="/users/new"
          className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors text-sm font-medium"
        >
          <Plus className="w-4 h-4" />
          Create user
        </Link>
      </div>

      {stats && (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
          <StatCard icon={Users} label="Users" value={stats.users} color="text-gray-600" bg="bg-gray-50" to="/users" />
          <StatCard icon={Key} label="DCD tokens active" value={stats.tokensActive} color="text-green-600" bg="bg-green-50" />
          <StatCard icon={AlertTriangle} label="Tokens expiring in 30 days" value={stats.tokensExpiring30} color="text-yellow-600" bg="bg-yellow-50" />
          <StatCard
            icon={HardDrive}
            label="S3 keys active"
            value={stats.s3Active}
            note={stats.s3Paused > 0 ? `${stats.s3Paused} paused` : undefined}
            color="text-blue-600"
            bg="bg-blue-50"
          />
          <StatCard icon={GitCompare} label="Users with drift" value={stats.drift} color={stats.drift > 0 ? 'text-amber-600' : 'text-gray-600'} bg={stats.drift > 0 ? 'bg-amber-50' : 'bg-gray-50'} to="/users" />
        </div>
      )}

      <div className="bg-white rounded-xl border border-gray-200 overflow-hidden">
        <h2 className="px-4 py-3 text-sm font-semibold text-gray-700 border-b border-gray-200">Expiring soon</h2>
        {isLoading ? (
          <div className="flex items-center justify-center py-8">
            <RefreshCw className="w-5 h-5 animate-spin text-gray-400" />
          </div>
        ) : expiring.length === 0 ? (
          <p className="px-4 py-6 text-sm text-gray-500">No DCD token expires in the next 30 days.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-200">
                <th className="text-left px-4 py-2 font-medium text-gray-500">Token</th>
                <th className="text-left px-4 py-2 font-medium text-gray-500">User</th>
                <th className="text-left px-4 py-2 font-medium text-gray-500">Expires</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {expiring.map((e) => (
                <tr key={e.credId} className="hover:bg-gray-50">
                  <td className="px-4 py-2 text-gray-700">{e.label}</td>
                  <td className="px-4 py-2">
                    <Link to={`/users/${e.userId}`} className="text-blue-600 hover:underline font-medium">{e.userName}</Link>
                  </td>
                  <td className="px-4 py-2">
                    <span className={cn('inline-block px-2 py-0.5 rounded text-xs', expiryToneClass(expiryTone(e.expiresAt)))}>{formatDate(e.expiresAt)}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

function StatCard({
  icon: Icon,
  label,
  value,
  note,
  color,
  bg,
  to,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: number;
  note?: string;
  color: string;
  bg: string;
  to?: string;
}) {
  const body = (
    <>
      <div className="flex items-center gap-2 mb-1">
        <Icon className={cn('w-4 h-4', color)} />
        <span className="text-xs text-gray-500">{label}</span>
      </div>
      <span className={cn('text-2xl font-bold', color)}>{value}</span>
      {note && <span className="ml-2 text-xs text-gray-500">{note}</span>}
    </>
  );
  const cls = cn('rounded-xl border border-gray-200 p-4 block', bg);
  return to ? <Link to={to} className={cn(cls, 'hover:border-gray-300')}>{body}</Link> : <div className={cls}>{body}</div>;
}
