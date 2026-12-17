import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { adoptUser, type AccountUser } from '@/api/client';
import Modal from '@/components/Modal';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';

interface AdoptDialogProps {
  /** The external user to adopt; null closes the dialog. */
  user: AccountUser | null;
  onClose: () => void;
}

const inputClass = 'w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';

/** Take an existing IONOS user into this workspace, then open its user page. */
export default function AdoptDialog({ user, onClose }: AdoptDialogProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');

  useEffect(() => {
    setName(user ? `${user.firstname} ${user.lastname}`.trim() || user.email : '');
    setPassword('');
  }, [user]);

  const adopt = useMutation({
    mutationFn: () => adoptUser(user!.ionosUserId, { name: name.trim(), password: password || undefined }),
    onSuccess: (resp) => {
      queryClient.invalidateQueries({ queryKey: ['accountUsers'] });
      queryClient.invalidateQueries({ queryKey: ['users'] });
      queryClient.invalidateQueries({ queryKey: ['userStats'] });
      toast.success('User adopted');
      setPassword('');
      onClose();
      if (resp.data) navigate(`/users/${resp.data.id}`);
    },
    onError: (err) => toast.error(`Could not adopt: ${err.message}`),
  });

  const close = () => {
    if (!adopt.isPending) onClose();
  };

  return (
    <Modal open={!!user} title="Adopt user" onClose={close}>
      {user && (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) adopt.mutate();
          }}
        >
          <p className="text-sm text-gray-600">
            Manage <strong>{user.email}</strong> with this tool. Its rights, shares, tokens and S3 keys are read from IONOS.
            Nothing is deleted. Existing secrets stay unknown to the tool.
          </p>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Name *</label>
            <input type="text" value={name} onChange={(e) => setName(e.target.value)} className={inputClass} autoFocus />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Password (optional)</label>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="off"
              className={inputClass}
            />
            <p className="text-xs text-gray-500 mt-1">
              Needed only to add DCD tokens later. It is checked with IONOS and stored encrypted.
            </p>
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={close}
              disabled={adopt.isPending}
              className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!name.trim() || adopt.isPending}
              className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {adopt.isPending && <Loader2 className="w-4 h-4 animate-spin" />}
              Adopt
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
