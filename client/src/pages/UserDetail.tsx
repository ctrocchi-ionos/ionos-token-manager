import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { toast } from 'sonner';
import { Plus, RefreshCw, Trash2, Pencil } from 'lucide-react';
import {
  getUser, listTemplates, syncUser, resolveDrift, updateUser, giveOwnGroup,
  addUserToken, removeUserToken, addS3Key, setS3KeyPaused, removeS3Key, ApiError,
  type Credential, type DriftItem, type ManagedUserDetail, type Rights, type SharedResource, type UpdateUserPayload,
} from '@/api/client';
import PermissionPicker from '@/components/PermissionPicker';
import ResourceBrowser from '@/components/ResourceBrowser';
import ConfirmDialog from '@/components/ConfirmDialog';
import Modal from '@/components/Modal';
import SecretReveal, { type SecretItem } from '@/components/SecretReveal';
import DriftList from '@/components/DriftList';
import DeleteUserDialog from '@/components/DeleteUserDialog';
import { cn, formatDate, statusColor, expiryTone, expiryToneClass, TTL_PRESETS } from '@/lib/utils';

/** IONOS allows 5 S3 keys per user. */
const MAX_S3_KEYS = 5;
const DEFAULT_TTL = 31536000;

const ORIGIN_LABEL: Record<string, string> = { created: 'created here', adopted: 'adopted', migrated: 'migrated' };

/** "EEAAAA…5KQ": enough of an access key to recognise it. */
function shortRef(ref: string): string {
  return ref.length > 14 ? `${ref.slice(0, 6)}…${ref.slice(-3)}` : ref;
}

/** Credentials that still exist in IONOS (revoked/expired ones are shown but have no actions). */
function isLive(c: Credential): boolean {
  return c.status === 'active' || c.status === 'paused';
}

const btnPrimary = 'flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
const btnSecondary = 'flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-gray-700 bg-gray-100 hover:bg-gray-200 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
const btnSmall = 'px-2.5 py-1 text-xs font-medium rounded-md transition-colors disabled:opacity-50';
const inputClass = 'w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent';

function Section({ title, actions, children }: { title: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="bg-white rounded-xl border border-gray-200 p-5 space-y-3">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-semibold text-gray-900">{title}</h2>
        {actions && <div className="flex gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

function StatusBadge({ status }: { status: string }) {
  const color = status === 'paused' ? 'text-amber-700 bg-amber-100' : statusColor(status);
  return <span className={cn('inline-block px-2 py-0.5 rounded text-xs font-medium capitalize', color)}>{status}</span>;
}

function isGroupShared(err: Error): err is ApiError {
  return err instanceof ApiError && err.code === 'GROUP_SHARED';
}

export default function UserDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const { data, isLoading, error } = useQuery({ queryKey: ['user', id], queryFn: () => getUser(id) });
  const user = data?.data;
  const { data: presetsResp } = useQuery({ queryKey: ['templates'], queryFn: () => listTemplates(), staleTime: 60_000 });
  const preset = user?.presetId ? presetsResp?.data?.find((p) => p.id === user.presetId) : undefined;
  const presetName = preset?.name ?? null;

  const [editing, setEditing] = useState<'rights' | 'shares' | null>(null);
  const [showRights, setShowRights] = useState(false);
  const [draftRights, setDraftRights] = useState<Rights>({});
  const [draftShares, setDraftShares] = useState<SharedResource[]>([]);
  const [groupShared, setGroupShared] = useState<string | null>(null);
  const [addingToken, setAddingToken] = useState(false);
  const [tokenLabel, setTokenLabel] = useState('');
  const [tokenTtl, setTokenTtl] = useState(DEFAULT_TTL);
  const [addingKey, setAddingKey] = useState(false);
  const [keyLabel, setKeyLabel] = useState('');
  const [secrets, setSecrets] = useState<SecretItem[] | null>(null);
  const [removing, setRemoving] = useState<Credential | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);

  const refreshLists = () => {
    queryClient.invalidateQueries({ queryKey: ['users'] });
    queryClient.invalidateQueries({ queryKey: ['userStats'] });
  };
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['user', id] });
    refreshLists();
  };
  /** Cache under the id the request was for: the route may have moved to another user meanwhile. */
  const setUser = (userId: string, u: ManagedUserDetail | undefined) => {
    if (u) queryClient.setQueryData(['user', userId], { success: true, data: u });
    refreshLists();
  };

  const sync = useMutation({
    mutationFn: (userId: string) => syncUser(userId),
    onSuccess: (r, userId) => setUser(userId, r.data),
    onError: (err) => toast.error(`Check failed: ${err.message}`),
  });

  // Opening the page runs a sync check in the background when the last one is over an hour old.
  const autoSynced = useRef<string | null>(null);
  useEffect(() => {
    if (user && user.status !== 'deleted' && user.syncStale && autoSynced.current !== id) {
      autoSynced.current = id;
      sync.mutate(id);
    }
  }, [user, id, sync]);

  const resolve = useMutation({
    mutationFn: ({ userId, item, action }: { userId: string; item: DriftItem; action: 'accept' | 'reapply' }) =>
      resolveDrift(userId, item.id, action),
    onMutate: ({ item }) => setResolvingId(item.id),
    onSuccess: (r, { userId }) => {
      setUser(userId, r.data);
      toast.success('Done');
    },
    onError: (err) => (isGroupShared(err) ? setGroupShared(err.message) : toast.error(err.message)),
    onSettled: () => setResolvingId(null),
  });

  const access = useMutation({
    mutationFn: (payload: UpdateUserPayload) => updateUser(id, payload),
    onSuccess: () => {
      toast.success('Saved in IONOS');
      setEditing(null);
      setGroupShared(null);
      refresh();
    },
    onError: (err) => {
      if (isGroupShared(err)) setGroupShared(err.message);
      else if (err instanceof ApiError && err.code === 'RIGHTS_DRIFT') toast.error(err.message);
      else toast.error(`Save failed: ${err.message}`);
    },
  });

  const ownGroup = useMutation({
    mutationFn: () => giveOwnGroup(id),
    onSuccess: () => {
      toast.success('The user has its own group now');
      setGroupShared(null);
      refresh();
    },
    onError: (err) => toast.error(err.message),
  });

  const addToken = useMutation({
    mutationFn: () => addUserToken(id, { label: tokenLabel.trim(), ttlSeconds: tokenTtl }),
    onSuccess: (r) => {
      setAddingToken(false);
      setTokenLabel('');
      setTokenTtl(DEFAULT_TTL);
      if (r.data) setSecrets([{ label: 'DCD token', value: r.data.secrets.dcdToken, hidden: true }]);
      refresh();
    },
    onError: (err) => toast.error(`Could not add the token: ${err.message}`),
  });

  const addKey = useMutation({
    mutationFn: () => addS3Key(id, { label: keyLabel.trim() }),
    onSuccess: (r) => {
      setAddingKey(false);
      setKeyLabel('');
      if (r.data) {
        setSecrets([
          { label: 'Access key', value: r.data.secrets.s3AccessKey },
          { label: 'Secret key', value: r.data.secrets.s3SecretKey, hidden: true },
        ]);
      }
      refresh();
    },
    onError: (err) => toast.error(`Could not add the key: ${err.message}`),
  });

  const pause = useMutation({
    mutationFn: ({ cred, paused }: { cred: Credential; paused: boolean }) => setS3KeyPaused(id, cred.id, paused),
    onSuccess: (_r, { paused }) => {
      toast.success(paused ? 'Key paused' : 'Key resumed');
      refresh();
    },
    onError: (err) => toast.error(err.message),
  });

  const remove = useMutation({
    mutationFn: (cred: Credential) => (cred.kind === 'dcd_token' ? removeUserToken(id, cred.id) : removeS3Key(id, cred.id)),
    onSuccess: (r) => {
      toast.success(r.data?.message ?? 'Removed');
      refresh();
    },
    onError: (err) => toast.error(`Could not remove: ${err.message}`),
    onSettled: () => setRemoving(null),
  });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-12">
        <RefreshCw className="w-5 h-5 animate-spin text-gray-400" />
        <span className="ml-2 text-gray-500">Loading user...</span>
      </div>
    );
  }
  if (error || !user) {
    return (
      <div className="space-y-4">
        <Link to="/users" className="text-sm text-blue-600 hover:underline">← Users</Link>
        <div className="bg-white border border-red-200 text-red-700 rounded-xl p-4 text-sm">{(error as Error | null)?.message ?? 'User not found'}</div>
      </div>
    );
  }

  const readOnly = user.status === 'deleted';
  const rightsOn = Object.values(user.permissions).filter(Boolean).length;
  const tokens = user.credentials.filter((c) => c.kind === 'dcd_token');
  const keys = user.credentials.filter((c) => c.kind === 's3_key');
  const liveKeys = keys.filter(isLive).length;
  const busy = access.isPending || ownGroup.isPending;
  // A rights edit is refused while IONOS has other rights than the tool: resolve that first.
  const rightsDrift = user.drift.some((d) => d.kind === 'rights');

  const startEdit = (what: 'rights' | 'shares') => {
    setDraftRights({ ...user.permissions });
    setDraftShares(user.sharedResources.map((s) => ({ ...s })));
    setEditing(what);
  };
  const cancelEdit = () => {
    setEditing(null);
    setGroupShared(null);
  };

  return (
    <div className="space-y-6">
      <Link to="/users" className="text-sm text-blue-600 hover:underline">← Users</Link>

      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-bold text-gray-900">{user.name}</h1>
            <span className="text-sm text-gray-500">{presetName ?? 'Custom'}</span>
            <StatusBadge status={user.status} />
          </div>
          <p className="text-sm text-gray-500">
            {user.email} · {ORIGIN_LABEL[user.origin] ?? user.origin} {formatDate(user.createdAt)} ·{' '}
            {user.deleteMode === 'keep_in_ionos' ? 'kept in IONOS on delete' : 'deleted in IONOS on delete'}
          </p>
          {user.description && <p className="text-sm text-gray-600">{user.description}</p>}
        </div>
        {!readOnly && (
          <div className="flex gap-2">
            <button onClick={() => sync.mutate(id)} disabled={sync.isPending} className={btnSecondary}>
              <RefreshCw className={cn('w-3.5 h-3.5', sync.isPending && 'animate-spin')} />
              {sync.isPending ? 'Checking…' : 'Check now'}
            </button>
            <button
              onClick={() => setDeleting(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 rounded-lg transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Delete user
            </button>
          </div>
        )}
      </div>

      {readOnly && (
        <div className="bg-gray-50 border border-gray-200 text-gray-700 rounded-xl p-4 text-sm">
          This user was removed from the tool {formatDate(user.deletedAt)}. The page is read only.
        </div>
      )}

      {groupShared && (
        <div className="flex flex-wrap items-center justify-between gap-3 bg-amber-50 border border-amber-200 text-amber-900 rounded-xl p-4 text-sm">
          <p>{groupShared}</p>
          <button onClick={() => ownGroup.mutate()} disabled={ownGroup.isPending} className={btnPrimary}>
            {ownGroup.isPending ? 'Working…' : 'Give this user its own group'}
          </button>
        </div>
      )}

      {/* Rights */}
      <Section
        title={`Rights (${rightsOn} on)`}
        actions={!readOnly && editing !== 'rights' && (
          <button
            onClick={() => startEdit('rights')}
            disabled={editing !== null || rightsDrift}
            title={rightsDrift ? 'Rights were changed in IONOS. Resolve the rights difference first.' : undefined}
            className={btnSecondary}
          >
            <Pencil className="w-3.5 h-3.5" />
            Edit
          </button>
        )}
      >
        {editing === 'rights' ? (
          <>
            <PermissionPicker value={draftRights} onChange={setDraftRights} />
            <div className="flex justify-end gap-2">
              <button onClick={cancelEdit} disabled={busy} className={btnSecondary}>Cancel</button>
              <button onClick={() => access.mutate({ permissions: draftRights })} disabled={busy} className={btnPrimary}>
                {access.isPending ? 'Saving…' : 'Save'}
              </button>
            </div>
          </>
        ) : showRights ? (
          <>
            <PermissionPicker value={user.permissions} onChange={() => {}} readOnly />
            <button onClick={() => setShowRights(false)} className="text-sm text-blue-600 hover:underline">Hide rights</button>
          </>
        ) : (
          <button onClick={() => setShowRights(true)} className="text-sm text-blue-600 hover:underline">Show rights</button>
        )}
      </Section>

      {/* Shares */}
      <Section
        title="Shared"
        actions={!readOnly && editing !== 'shares' && (
          <button onClick={() => startEdit('shares')} disabled={editing !== null} className={btnSecondary}>
            <Pencil className="w-3.5 h-3.5" />
            Edit
          </button>
        )}
      >
        {editing === 'shares' ? (
          <>
            <ResourceBrowser value={draftShares} onChange={setDraftShares} viewOnly={preset?.viewOnlyShares} />
            <div className="flex justify-end gap-2">
              <button onClick={cancelEdit} disabled={busy} className={btnSecondary}>Cancel</button>
              <button onClick={() => access.mutate({ sharedResources: draftShares })} disabled={busy} className={btnPrimary}>
                {access.isPending ? 'Saving…' : 'Save'}
              </button>
            </div>
          </>
        ) : user.sharedResources.length === 0 ? (
          <p className="text-sm text-gray-500">Nothing shared.</p>
        ) : (
          <ul className="flex flex-wrap gap-2 text-sm">
            {user.sharedResources.map((s) => (
              <li key={s.resourceId} className="px-2.5 py-1 rounded-lg bg-gray-100 text-gray-700">
                {s.name || s.resourceId}{' '}
                <span className="text-xs text-gray-500">
                  ({s.type}, {[s.editPrivilege ? 'edit' : 'view', s.sharePrivilege && 'share'].filter(Boolean).join(', ')})
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {/* DCD tokens */}
      <Section
        title="DCD tokens"
        actions={!readOnly && (
          <button
            onClick={() => setAddingToken(true)}
            disabled={!user.hasPassword}
            title={user.hasPassword ? undefined : 'The tool does not hold this user\'s password'}
            className={btnPrimary}
          >
            <Plus className="w-3.5 h-3.5" />
            Add token
          </button>
        )}
      >
        {!readOnly && !user.hasPassword && (
          <p className="text-xs text-gray-500">Adding tokens needs the user's password, and the tool does not hold it.</p>
        )}
        {tokens.length === 0 ? (
          <p className="text-sm text-gray-500">No DCD tokens.</p>
        ) : (
          <ul className="divide-y divide-gray-100">
            {tokens.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                <span className="font-medium text-gray-900 min-w-[140px]">{c.label || 'DCD token'}</span>
                <StatusBadge status={c.status} />
                {c.expiresAt && (
                  <span className={cn('px-2 py-0.5 rounded text-xs', c.status === 'active' ? expiryToneClass(expiryTone(c.expiresAt)) : 'text-gray-500')}>
                    {new Date(c.expiresAt).getTime() < Date.now() ? 'expired' : 'expires'} {formatDate(c.expiresAt)}
                  </span>
                )}
                <span className="text-xs text-gray-400 font-mono">{shortRef(c.ionosRef)}</span>
                {!readOnly && c.status === 'active' && (
                  <button onClick={() => setRemoving(c)} className={cn(btnSmall, 'ml-auto text-red-700 bg-red-50 hover:bg-red-100')}>
                    Remove
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      {/* S3 keys */}
      <Section
        title={`S3 keys (${liveKeys} of ${MAX_S3_KEYS})`}
        actions={!readOnly && (
          <button
            onClick={() => setAddingKey(true)}
            disabled={liveKeys >= MAX_S3_KEYS}
            title={liveKeys >= MAX_S3_KEYS ? `IONOS allows ${MAX_S3_KEYS} keys per user` : undefined}
            className={btnPrimary}
          >
            <Plus className="w-3.5 h-3.5" />
            Add key
          </button>
        )}
      >
        {!readOnly && liveKeys >= MAX_S3_KEYS && (
          <p className="text-xs text-gray-500">This user has {MAX_S3_KEYS} keys, the IONOS limit. Remove one to add another.</p>
        )}
        {keys.length === 0 ? (
          <p className="text-sm text-gray-500">No S3 keys.</p>
        ) : (
          <ul className="divide-y divide-gray-100">
            {keys.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center gap-3 py-2 text-sm">
                <span className="font-mono text-gray-900 min-w-[140px]" title={c.ionosRef}>{shortRef(c.ionosRef)}</span>
                <StatusBadge status={c.status} />
                <span className="text-xs text-gray-500">created {formatDate(c.createdAt)}</span>
                {c.label && <span className="text-xs text-gray-600">{c.label}</span>}
                {!readOnly && isLive(c) && (
                  <div className="ml-auto flex gap-2">
                    <button
                      onClick={() => pause.mutate({ cred: c, paused: c.status === 'active' })}
                      disabled={pause.isPending}
                      className={cn(btnSmall, 'text-gray-700 bg-gray-100 hover:bg-gray-200')}
                    >
                      {c.status === 'active' ? 'Pause' : 'Resume'}
                    </button>
                    <button onClick={() => setRemoving(c)} className={cn(btnSmall, 'text-red-700 bg-red-50 hover:bg-red-100')}>
                      Remove
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      {/* Drift */}
      <Section title="Drift">
        <DriftList
          items={user.drift}
          lastSyncAt={user.lastSyncAt}
          checking={sync.isPending}
          busyId={resolvingId}
          readOnly={readOnly}
          onResolve={(item, action) => resolve.mutate({ userId: id, item, action })}
        />
      </Section>

      {/* Dialogs */}
      <Modal open={addingToken} title="Add DCD token" onClose={addToken.isPending ? undefined : () => setAddingToken(false)}>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            addToken.mutate();
          }}
        >
          <label className="block text-sm">
            <span className="text-gray-700">Label</span>
            <input value={tokenLabel} onChange={(e) => setTokenLabel(e.target.value)} maxLength={100} placeholder="e.g. prod app v2" className={cn(inputClass, 'mt-1')} />
          </label>
          <label className="block text-sm">
            <span className="text-gray-700">Lifetime</span>
            <select value={tokenTtl} onChange={(e) => setTokenTtl(Number(e.target.value))} className={cn(inputClass, 'mt-1')}>
              {TTL_PRESETS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setAddingToken(false)} disabled={addToken.isPending} className={btnSecondary}>Cancel</button>
            <button type="submit" disabled={addToken.isPending} className={btnPrimary}>{addToken.isPending ? 'Adding…' : 'Add token'}</button>
          </div>
        </form>
      </Modal>

      <Modal open={addingKey} title="Add S3 key" onClose={addKey.isPending ? undefined : () => setAddingKey(false)}>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            addKey.mutate();
          }}
        >
          <label className="block text-sm">
            <span className="text-gray-700">Label</span>
            <input value={keyLabel} onChange={(e) => setKeyLabel(e.target.value)} maxLength={100} placeholder="e.g. backup job" className={cn(inputClass, 'mt-1')} />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setAddingKey(false)} disabled={addKey.isPending} className={btnSecondary}>Cancel</button>
            <button type="submit" disabled={addKey.isPending} className={btnPrimary}>{addKey.isPending ? 'Adding…' : 'Add key'}</button>
          </div>
        </form>
      </Modal>

      <Modal open={secrets !== null} title="Save the new secret" wide>
        {secrets && <SecretReveal secrets={secrets} onDone={() => setSecrets(null)} />}
      </Modal>

      <ConfirmDialog
        open={removing !== null}
        title={removing?.kind === 'dcd_token' ? 'Remove DCD token' : 'Remove S3 key'}
        message={`"${removing ? removing.label || shortRef(removing.ionosRef) : ''}" is deleted in IONOS. Anything using it stops working.`}
        confirmLabel={remove.isPending ? 'Removing…' : 'Remove'}
        confirmVariant="danger"
        onConfirm={() => removing && !remove.isPending && remove.mutate(removing)}
        onCancel={() => !remove.isPending && setRemoving(null)}
      />

      <DeleteUserDialog
        open={deleting}
        user={user}
        onClose={() => setDeleting(false)}
        onDeleted={() => {
          setDeleting(false);
          refreshLists();
          queryClient.removeQueries({ queryKey: ['user', id] });
          navigate('/users');
        }}
      />
    </div>
  );
}
