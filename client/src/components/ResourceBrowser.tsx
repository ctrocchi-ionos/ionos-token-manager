import { useQuery } from '@tanstack/react-query';
import { listShareable, type SharedResource, type ShareableResource } from '@/api/client';
import { AlertTriangle, Boxes, Camera, Loader2, Network, Server, type LucideIcon } from 'lucide-react';

interface ResourceBrowserProps {
  value: SharedResource[];
  onChange: (value: SharedResource[]) => void;
  /** Every share is view-only (e.g. the Read-only preset): the edit and share boxes are hidden. */
  viewOnly?: boolean;
}

/** The 4 resource types IONOS can share with a group, in display order. */
const TYPES: Array<{ type: string; label: string; icon: LucideIcon }> = [
  { type: 'datacenter', label: 'Data centers', icon: Server },
  { type: 'k8s', label: 'Kubernetes clusters', icon: Boxes },
  { type: 'ipblock', label: 'IP blocks', icon: Network },
  { type: 'snapshot', label: 'Snapshots', icon: Camera },
];

/** Pick the resources of the selected DCD account to share with a user. */
export default function ResourceBrowser({ value, onChange, viewOnly }: ResourceBrowserProps) {
  const { data, isLoading, error } = useQuery({
    queryKey: ['shareable'],
    queryFn: () => listShareable(),
  });

  const items = data?.data?.items ?? [];
  const warnings = data?.data?.warnings ?? [];
  // Shared now but not in the list (removed in IONOS, or its type failed to load): shown, so they can be unticked.
  const missing = value.filter((s) => !items.some((it) => it.id === s.resourceId));

  const isSelected = (id: string) => value.some((r) => r.resourceId === id);

  const toggleResource = (res: ShareableResource) => {
    if (isSelected(res.id)) {
      onChange(value.filter((r) => r.resourceId !== res.id));
    } else {
      onChange([...value, { resourceId: res.id, type: res.type, name: res.name, editPrivilege: !viewOnly, sharePrivilege: false }]);
    }
  };

  const toggleFlag = (id: string, flag: 'editPrivilege' | 'sharePrivilege') => {
    onChange(value.map((r) => (r.resourceId === id ? { ...r, [flag]: !r[flag] } : r)));
  };

  if (isLoading) {
    return (
      <div className="flex items-center gap-2 text-sm text-gray-500 py-4">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading resources from IONOS...
      </div>
    );
  }

  if (error) {
    return (
      <div className="text-sm text-red-600 py-4">
        Could not load resources. Check this DCD account's API token in Settings.
      </div>
    );
  }

  const row = (res: ShareableResource, Icon: LucideIcon, note?: string) => {
    const resource = value.find((r) => r.resourceId === res.id);
    return (
      <div
        key={res.id}
        className={`border rounded-lg p-3 transition-colors ${resource ? 'border-blue-300 bg-blue-50' : 'border-gray-200 bg-white'}`}
      >
        <div className="flex items-center gap-3">
          <input
            type="checkbox"
            checked={!!resource}
            onChange={() => toggleResource(res)}
            className="rounded border-gray-300 text-blue-600"
          />
          <Icon className="w-4 h-4 text-gray-400" />
          <div className="flex-1 min-w-0">
            <span className="font-medium text-sm">{res.name}</span>
            {res.location && <span className="text-xs text-gray-400 ml-2">{res.location}</span>}
            {note && <span className="text-xs text-amber-600 ml-2">{note}</span>}
          </div>
          {resource && viewOnly && <span className="text-xs text-gray-500">view only</span>}
        </div>

        {resource && !viewOnly && (
          <div className="flex gap-4 mt-2 ml-9 text-xs">
            <label className="flex items-center gap-1 cursor-pointer">
              <input
                type="checkbox"
                checked={resource.editPrivilege}
                onChange={() => toggleFlag(res.id, 'editPrivilege')}
                className="rounded border-gray-300 text-blue-600"
              />
              Can edit
            </label>
            <label className="flex items-center gap-1 cursor-pointer">
              <input
                type="checkbox"
                checked={resource.sharePrivilege}
                onChange={() => toggleFlag(res.id, 'sharePrivilege')}
                className="rounded border-gray-300 text-blue-600"
              />
              Can share
            </label>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-500">
        Select what to share with this user. With nothing selected, the user has only its rights.
        {viewOnly && ' Shares are view-only: the user can look, not change.'}
      </p>

      {warnings.map((w) => (
        <div key={w} className="flex items-center gap-2 text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
          {w}
        </div>
      ))}

      {TYPES.map(({ type, label, icon }) => {
        const ofType = items.filter((it) => it.type === type);
        return (
          <div key={type} className="space-y-2">
            <h4 className="text-sm font-medium text-gray-700">{label} ({ofType.length})</h4>
            {ofType.length === 0 ? (
              <p className="text-xs text-gray-400">None found.</p>
            ) : (
              ofType.map((it) => row(it, icon))
            )}
          </div>
        );
      })}

      {missing.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-sm font-medium text-gray-700">Shared now, not listed above ({missing.length})</h4>
          {missing.map((s) =>
            row(
              { id: s.resourceId, type: s.type, name: s.name || s.resourceId },
              TYPES.find((t) => t.type === s.type)?.icon ?? Server,
              s.type,
            ),
          )}
        </div>
      )}
    </div>
  );
}
