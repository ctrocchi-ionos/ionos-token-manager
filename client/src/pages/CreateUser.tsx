import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  createUser,
  listTemplates,
  type CreateUserPayload,
  type CreateUserResult,
  type PermissionTemplate,
  type SharedResource,
} from '@/api/client';
import { useAccounts } from '@/lib/account-context';
import PermissionPicker from '@/components/PermissionPicker';
import ResourceBrowser from '@/components/ResourceBrowser';
import SecretReveal, { type SecretItem } from '@/components/SecretReveal';
import { countEnabledPermissions, getEnabledPermissionLabels } from '@/lib/permissions';
import { cn, TTL_PRESETS } from '@/lib/utils';
import { toast } from 'sonner';
import { AlertTriangle, ArrowLeft, ArrowRight, Check, Info, Loader2, Lock } from 'lucide-react';

const STEPS = ['Name', 'Preset & rights', 'Resources', 'Credentials', 'Review', 'Done'];
const DEFAULT_PRESET = 'vdc-operator';
const DEFAULT_TTL = 31536000; // 1 year, the most IONOS allows
const inputClass = 'w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';

function ttlLabel(seconds: number): string {
  return TTL_PRESETS.find((t) => t.value === seconds)?.label ?? `${seconds} seconds`;
}

export default function CreateUser() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { current } = useAccounts();
  const [step, setStep] = useState(0);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [preset, setPreset] = useState<PermissionTemplate | null>(null);
  const [permissions, setPermissions] = useState<Record<string, boolean>>({});
  const [shares, setShares] = useState<SharedResource[]>([]);
  const [withToken, setWithToken] = useState(true);
  const [tokenLabel, setTokenLabel] = useState('');
  const [ttlSeconds, setTtlSeconds] = useState(DEFAULT_TTL);
  const [withKey, setWithKey] = useState(false);
  const [keyLabel, setKeyLabel] = useState('');
  const [result, setResult] = useState<CreateUserResult | null>(null);

  const { data: templatesResp, isLoading: presetsLoading } = useQuery({
    queryKey: ['templates'],
    queryFn: () => listTemplates(),
  });
  const templates = templatesResp?.data ?? [];
  const presets = templates.filter((t) => t.isBuiltin);
  const custom = templates.filter((t) => !t.isBuiltin);

  const viewOnly = preset?.viewOnlyShares === true;
  const sharesAllowed = preset?.allowShares !== false;

  const choosePreset = (t: PermissionTemplate) => {
    setPreset(t);
    setPermissions({ ...t.permissions });
    setWithToken(t.credentials.dcdToken);
    setWithKey(t.credentials.s3Key);
    if (!t.allowShares) setShares([]);
    else if (t.viewOnlyShares) setShares((s) => s.map((r) => ({ ...r, editPrivilege: false, sharePrivilege: false })));
  };

  // The common case is preselected.
  useEffect(() => {
    const def = templatesResp?.data?.find((t) => t.id === DEFAULT_PRESET);
    if (!preset && def) choosePreset(def);
  }, [templatesResp, preset]);

  const createMut = useMutation({
    mutationFn: (payload: CreateUserPayload) => createUser(payload),
    onSuccess: (resp) => {
      if (!resp.data) return;
      setResult(resp.data);
      setStep(5);
      queryClient.invalidateQueries({ queryKey: ['users'] });
      queryClient.invalidateQueries({ queryKey: ['userStats'] });
      queryClient.invalidateQueries({ queryKey: ['accountUsers'] });
      toast.success('User created');
    },
    onError: (err) => toast.error(`Could not create the user: ${err.message}`),
  });

  const canProceed = () => {
    switch (step) {
      case 0: return name.trim().length > 0;
      case 1: return preset !== null; // 0 rights is allowed
      default: return true;
    }
  };

  const handleCreate = () => {
    createMut.mutate({
      name: name.trim(),
      description: description.trim() || undefined,
      // Only built-in presets are known to the server; a custom template just fills the rights.
      presetId: preset?.isBuiltin ? preset.id : undefined,
      permissions,
      sharedResources: sharesAllowed ? shares : [],
      dcdToken: withToken ? { label: tokenLabel.trim(), ttlSeconds } : undefined,
      s3Key: withKey ? { label: keyLabel.trim() } : undefined,
    });
  };

  if (!current?.hasToken || current.expired) {
    return (
      <div className="max-w-3xl mx-auto bg-yellow-50 border border-yellow-200 text-yellow-800 rounded-xl p-6 text-sm">
        DCD account <strong>{current?.label}</strong> {current?.hasToken ? 'has an expired API token' : 'has no API token yet'}.
        {' '}<Link to="/settings" className="underline font-medium">Add or replace it in Settings</Link> to create users here.
      </div>
    );
  }

  const secrets: SecretItem[] = [];
  if (result?.secrets.dcdToken) secrets.push({ label: 'DCD token', value: result.secrets.dcdToken, hidden: true });
  if (result?.secrets.s3AccessKey) secrets.push({ label: 'S3 access key', value: result.secrets.s3AccessKey });
  if (result?.secrets.s3SecretKey) secrets.push({ label: 'S3 secret key', value: result.secrets.s3SecretKey, hidden: true });

  const presetCard = (t: PermissionTemplate) => (
    <button
      key={t.id}
      type="button"
      onClick={() => choosePreset(t)}
      className={cn(
        'text-left p-3 border rounded-lg text-sm transition-colors',
        preset?.id === t.id ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:border-gray-300 bg-white',
      )}
    >
      <div className="font-medium flex items-center gap-1.5">
        {t.name}
        {t.isBuiltin && <Lock className="w-3 h-3 text-gray-400" />}
      </div>
      {t.description && <div className="text-xs text-gray-500 mt-0.5">{t.description}</div>}
    </button>
  );

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <h1 className="text-2xl font-bold text-gray-900">Create user</h1>

      <div className="text-sm text-gray-600 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">
        Creating in DCD account <strong>{current.label}</strong> (contract {current.contractNumber})
      </div>

      {/* Stepper */}
      <div className="flex items-center gap-1 flex-wrap">
        {STEPS.map((label, i) => (
          <div key={label} className="flex items-center">
            <div
              className={cn(
                'flex items-center justify-center w-7 h-7 rounded-full text-xs font-medium',
                i < step ? 'bg-blue-600 text-white' :
                i === step ? 'bg-blue-600 text-white ring-2 ring-blue-200' :
                'bg-gray-200 text-gray-500',
              )}
            >
              {i < step ? <Check className="w-3.5 h-3.5" /> : i + 1}
            </div>
            <span className={cn('ml-1.5 text-xs hidden sm:inline', i === step ? 'text-gray-900 font-medium' : 'text-gray-400')}>
              {label}
            </span>
            {i < STEPS.length - 1 && <div className="w-6 h-px bg-gray-300 mx-2" />}
          </div>
        ))}
      </div>

      <div className="bg-white rounded-xl border border-gray-200 p-6">
        {step === 0 && (
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Name *</label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. shop-prod"
                className={inputClass}
                autoFocus
              />
              <p className="text-xs text-gray-500 mt-1">
                One user per app and environment is safest. Use <span className="font-mono">&lt;app&gt;-&lt;env&gt;</span>.
              </p>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Description</label>
              <textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="What is this user for?"
                rows={2}
                className={`${inputClass} resize-none`}
              />
            </div>
          </div>
        )}

        {step === 1 && (
          <div className="space-y-5">
            <div>
              <h3 className="font-medium text-gray-900 mb-1">Preset</h3>
              <p className="text-sm text-gray-500 mb-3">A starting point. You can still switch each right on or off below.</p>
              {presetsLoading ? (
                <Loader2 className="w-4 h-4 animate-spin text-gray-400" />
              ) : (
                <div className="grid grid-cols-2 gap-2">{presets.map(presetCard)}</div>
              )}
              {custom.length > 0 && (
                <>
                  <p className="text-xs font-medium text-gray-500 mt-4 mb-2">Your templates</p>
                  <div className="grid grid-cols-2 gap-2">{custom.map(presetCard)}</div>
                </>
              )}
            </div>
            {viewOnly && (
              <p className="flex items-center gap-2 text-sm text-gray-600 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
                <Info className="w-4 h-4 text-gray-400 shrink-0" />
                Shares will be view-only. Without shares, this user can see nothing.
              </p>
            )}
            <div>
              <h3 className="font-medium text-gray-900 mb-1">Rights ({countEnabledPermissions(permissions)} on)</h3>
              <p className="text-sm text-gray-500 mb-3">What the user may do in IONOS. No rights at all is fine.</p>
              <PermissionPicker value={permissions} onChange={setPermissions} />
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-4">
            <div>
              <h3 className="font-medium text-gray-900 mb-1">Resources (optional)</h3>
              <p className="text-sm text-gray-500">Share data centers, clusters, IP blocks or snapshots with this user.</p>
            </div>
            {sharesAllowed ? (
              <ResourceBrowser value={shares} onChange={setShares} viewOnly={viewOnly} />
            ) : (
              <p className="flex items-center gap-2 text-sm text-gray-600 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2">
                <Info className="w-4 h-4 text-gray-400 shrink-0" />
                The {preset?.name} preset shares no resources. Nothing to pick here.
              </p>
            )}
          </div>
        )}

        {step === 3 && (
          <div className="space-y-5">
            <div className="space-y-3">
              <label className="flex items-center gap-2 text-sm font-medium text-gray-900">
                <input type="checkbox" checked={withToken} onChange={(e) => setWithToken(e.target.checked)} className="rounded border-gray-300 text-blue-600" />
                DCD token
              </label>
              {withToken && (
                <div className="grid grid-cols-2 gap-3 ml-6">
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Label</label>
                    <input type="text" value={tokenLabel} onChange={(e) => setTokenLabel(e.target.value)} placeholder="e.g. prod app v1" className={inputClass} />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Lifetime</label>
                    <select value={ttlSeconds} onChange={(e) => setTtlSeconds(Number(e.target.value))} className={inputClass}>
                      {TTL_PRESETS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                    </select>
                  </div>
                </div>
              )}
            </div>

            <div className="space-y-3">
              <label className="flex items-center gap-2 text-sm font-medium text-gray-900">
                <input type="checkbox" checked={withKey} onChange={(e) => setWithKey(e.target.checked)} className="rounded border-gray-300 text-blue-600" />
                S3 key
              </label>
              {withKey && (
                <div className="ml-6 space-y-2">
                  <div className="w-1/2 pr-1.5">
                    <label className="block text-xs text-gray-500 mb-1">Label</label>
                    <input type="text" value={keyLabel} onChange={(e) => setKeyLabel(e.target.value)} placeholder="e.g. backups" className={inputClass} />
                  </div>
                  {preset?.id === DEFAULT_PRESET && (
                    <p className="flex items-start gap-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                      <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                      A leaked S3 key would belong to the same user that can change your servers. A separate S3-only user is safer.
                    </p>
                  )}
                </div>
              )}
            </div>

            {!withToken && !withKey && (
              <p className="text-xs text-gray-500">No credentials now. You can add them later on the user page.</p>
            )}
          </div>
        )}

        {step === 4 && (
          <div className="space-y-4">
            <h3 className="font-medium text-gray-900 mb-3">Review</h3>
            <dl className="space-y-3 text-sm">
              <div>
                <dt className="text-gray-500">Name</dt>
                <dd className="font-medium">{name.trim()}</dd>
              </div>
              {description.trim() && (
                <div>
                  <dt className="text-gray-500">Description</dt>
                  <dd>{description.trim()}</dd>
                </div>
              )}
              <div>
                <dt className="text-gray-500">Preset</dt>
                <dd>{preset?.name}</dd>
              </div>
              <div>
                <dt className="text-gray-500">Rights ({countEnabledPermissions(permissions)} on)</dt>
                <dd className="flex flex-wrap gap-1 mt-1">
                  {countEnabledPermissions(permissions) === 0 && <span className="text-gray-400">None</span>}
                  {getEnabledPermissionLabels(permissions).map((label) => (
                    <span key={label} className="inline-block px-2 py-0.5 bg-blue-50 text-blue-700 rounded text-xs">{label}</span>
                  ))}
                </dd>
              </div>
              <div>
                <dt className="text-gray-500">Shared ({sharesAllowed ? shares.length : 0})</dt>
                <dd>
                  {!sharesAllowed || shares.length === 0 ? (
                    <span className="text-gray-400">Nothing</span>
                  ) : shares.map((r) => (
                    <div key={r.resourceId} className="text-xs">
                      {r.name} ({r.type}, {r.editPrivilege ? 'edit' : 'view'}{r.sharePrivilege ? ', share' : ''})
                    </div>
                  ))}
                </dd>
              </div>
              <div>
                <dt className="text-gray-500">Credentials</dt>
                <dd className="space-y-0.5">
                  {withToken && <div>DCD token{tokenLabel.trim() && ` "${tokenLabel.trim()}"`}, valid {ttlLabel(ttlSeconds)}</div>}
                  {withKey && <div>S3 key{keyLabel.trim() && ` "${keyLabel.trim()}"`}</div>}
                  {!withToken && !withKey && <span className="text-gray-400">None</span>}
                </dd>
              </div>
            </dl>
          </div>
        )}

        {step === 5 && result && (
          <div className="space-y-4">
            <h3 className="font-medium text-green-700">User "{result.user.name}" created</h3>
            {secrets.length > 0 ? (
              <SecretReveal secrets={secrets} onDone={() => navigate(`/users/${result.user.id}`)} doneLabel="Go to user" />
            ) : (
              <button
                onClick={() => navigate(`/users/${result.user.id}`)}
                className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 text-sm font-medium"
              >
                Go to user
              </button>
            )}
          </div>
        )}
      </div>

      {step < 5 && (
        <div className="flex justify-between">
          <button
            onClick={() => (step === 0 ? navigate('/users') : setStep(step - 1))}
            disabled={createMut.isPending}
            className="flex items-center gap-2 px-4 py-2 text-sm font-medium text-gray-600 hover:text-gray-900"
          >
            <ArrowLeft className="w-4 h-4" />
            {step === 0 ? 'Cancel' : 'Back'}
          </button>

          {step < 4 ? (
            <button
              onClick={() => setStep(step + 1)}
              disabled={!canProceed()}
              className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium"
            >
              Next
              <ArrowRight className="w-4 h-4" />
            </button>
          ) : (
            <button
              onClick={handleCreate}
              disabled={createMut.isPending}
              className="flex items-center gap-2 px-6 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50 text-sm font-medium"
            >
              {createMut.isPending ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Creating...
                </>
              ) : (
                <>
                  <Check className="w-4 h-4" />
                  Create user
                </>
              )}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
