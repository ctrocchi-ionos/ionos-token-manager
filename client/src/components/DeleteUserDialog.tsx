import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { getDeletePreview, deleteUser, ApiError, type ManagedUser } from '@/api/client';
import Modal from './Modal';

/** Must be typed exactly when buckets were found or could not be verified (the server checks it too). */
export const DELETE_PHRASE = 'I ACCEPT THE RISK OF LOSING THE BUCKETS';

type Mode = 'stop_managing' | 'delete_in_ionos';

interface DeleteUserDialogProps {
  open: boolean;
  user: ManagedUser;
  onClose: () => void;
  onDeleted: () => void;
}

export default function DeleteUserDialog({ open, user, onClose, onDeleted }: DeleteUserDialogProps) {
  const defaultMode: Mode = user.deleteMode === 'keep_in_ionos' ? 'stop_managing' : 'delete_in_ionos';
  const [mode, setMode] = useState<Mode>(defaultMode);
  const [phrase, setPhrase] = useState('');

  useEffect(() => {
    if (open) {
      setMode(defaultMode);
      setPhrase('');
    }
  }, [open, defaultMode]);

  // The preview runs the bucket check in IONOS: only when the user may really be deleted there.
  const preview = useQuery({
    queryKey: ['deletePreview', user.id],
    queryFn: () => getDeletePreview(user.id),
    enabled: open && mode === 'delete_in_ionos',
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const p = preview.data?.data;

  const remove = useMutation({
    mutationFn: () => deleteUser(user.id, { mode, phrase: mode === 'delete_in_ionos' && p?.needsPhrase ? phrase : undefined }),
    onSuccess: (r) => {
      toast.success(r.data?.message ?? 'Done');
      onDeleted();
    },
    onError: (err) => {
      toast.error(err.message);
      // Buckets may have appeared since the preview: show the fresh check
      if (err instanceof ApiError && err.code === 'PHRASE_REQUIRED') preview.refetch();
    },
  });

  const phraseOk = !p?.needsPhrase || phrase === DELETE_PHRASE;
  const canConfirm = !remove.isPending && (mode === 'stop_managing' || (!!p && !preview.isFetching && phraseOk));

  return (
    <Modal open={open} title={`Delete ${user.name}`} onClose={remove.isPending ? undefined : onClose} wide>
      <div className="space-y-4 text-sm">
        <fieldset className="space-y-2">
          <label className="flex items-start gap-2 cursor-pointer">
            <input type="radio" name="mode" checked={mode === 'stop_managing'} onChange={() => setMode('stop_managing')} className="mt-1" />
            <span>
              <span className="font-medium text-gray-900">Stop managing</span>
              <span className="block text-gray-500">Remove from the tool only. Nothing changes in IONOS.</span>
            </span>
          </label>
          <label className="flex items-start gap-2 cursor-pointer">
            <input type="radio" name="mode" checked={mode === 'delete_in_ionos'} onChange={() => setMode('delete_in_ionos')} className="mt-1" />
            <span>
              <span className="font-medium text-gray-900">Delete in IONOS too</span>
              <span className="block text-gray-500">Delete the user and everything below in IONOS.</span>
            </span>
          </label>
        </fieldset>

        {mode === 'delete_in_ionos' && (
          <div className="border border-gray-200 rounded-lg p-4 space-y-3">
            {preview.isFetching ? (
              <p className="flex items-center gap-2 text-gray-500">
                <Loader2 className="w-4 h-4 animate-spin" />
                Checking the user's group and buckets in IONOS…
              </p>
            ) : preview.error ? (
              <div className="space-y-2">
                <p className="text-red-600">Could not check: {(preview.error as Error).message}</p>
                <button onClick={() => preview.refetch()} className="text-blue-600 hover:underline">Try again</button>
              </div>
            ) : p ? (
              <>
                <p className="font-medium text-gray-900">This will be deleted in IONOS:</p>
                <ul className="list-disc pl-5 space-y-1 text-gray-700">
                  <li>The user {user.email}</li>
                  <li>
                    {p.groupWillBeDeleted
                      ? 'Its group'
                      : 'Not its group: the group has other members (or is gone). The user is only removed from it.'}
                  </li>
                  <li>{p.tokens} DCD token(s) and {p.s3Keys} S3 key(s)</li>
                </ul>
                {p.bucketCheck.buckets.length > 0 && (
                  <div className="space-y-1 text-red-700">
                    <p className="flex items-start gap-2 font-medium">
                      <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                      This user owns {p.bucketCheck.buckets.length} bucket(s):
                    </p>
                    <ul className="list-disc pl-11 space-y-1">
                      {p.bucketCheck.buckets.map((b) => (
                        <li key={`${b.endpoint}/${b.name}`}>
                          {b.name} <span className="text-red-500">({b.endpoint})</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {!p.bucketCheck.verified && (
                  <p className="flex items-start gap-2 text-red-700">
                    <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                    Buckets could not be verified{p.bucketCheck.reason ? ` (${p.bucketCheck.reason})` : ''}.
                  </p>
                )}
                {p.needsPhrase ? (
                  <p className="text-red-700">
                    Buckets are NOT deleted. They stay in IONOS without an owner: nobody can reach them with this user's keys,
                    and they may still cost money. Empty or move them first.
                  </p>
                ) : (
                  <p className="text-gray-500">No buckets found.</p>
                )}

                {p.needsPhrase && (
                  <div className="space-y-1">
                    <label htmlFor="delete-phrase" className="block text-gray-700">
                      Type <span className="font-mono font-medium">{DELETE_PHRASE}</span> to confirm.
                    </label>
                    <input
                      id="delete-phrase"
                      type="text"
                      value={phrase}
                      onChange={(e) => setPhrase(e.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                      className="w-full px-3 py-2 border border-gray-300 rounded-lg font-mono text-xs focus:outline-none focus:ring-2 focus:ring-red-500"
                    />
                  </div>
                )}
              </>
            ) : null}
          </div>
        )}

        <div className="flex justify-end gap-3 pt-2">
          <button
            onClick={onClose}
            disabled={remove.isPending}
            className="px-4 py-2 text-sm font-medium text-gray-700 bg-gray-100 hover:bg-gray-200 rounded-lg transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            onClick={() => remove.mutate()}
            disabled={!canConfirm}
            className="px-4 py-2 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {remove.isPending ? 'Working…' : mode === 'stop_managing' ? 'Stop managing' : 'Delete in IONOS'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
