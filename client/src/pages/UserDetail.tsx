// Placeholder: replaced by the full user page.
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { getUser } from '@/api/client';

export default function UserDetail() {
  const { id = '' } = useParams();
  const { data, isLoading, error } = useQuery({ queryKey: ['user', id], queryFn: () => getUser(id) });
  const user = data?.data;

  return (
    <div className="space-y-4">
      <Link to="/users" className="text-sm text-blue-600 hover:underline">← Users</Link>
      {isLoading ? (
        <p className="text-sm text-gray-400">Loading…</p>
      ) : error || !user ? (
        <p className="text-sm text-red-600">{(error as Error | null)?.message ?? 'User not found'}</p>
      ) : (
        <>
          <h1 className="text-2xl font-bold text-gray-900">{user.name}</h1>
          <p className="text-sm text-gray-500">{user.email}</p>
        </>
      )}
    </div>
  );
}
