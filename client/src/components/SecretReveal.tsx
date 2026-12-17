import { useState } from 'react';
import { Copy, Check, AlertTriangle, Eye, EyeOff } from 'lucide-react';

export interface SecretItem {
  label: string;
  value: string;
  /** Hidden until shown (e.g. a token or a secret key); an access key id can stay visible. */
  hidden?: boolean;
}

interface SecretRevealProps {
  secrets: SecretItem[];
  /** Enabled only once "I have saved these" is ticked. */
  onDone: () => void;
  doneLabel?: string;
}

function SecretRow({ item }: { item: SecretItem }) {
  const [copied, setCopied] = useState(false);
  const [visible, setVisible] = useState(!item.hidden);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(item.value);
    setCopied(true);
    setTimeout(() => setCopied(false), 3000);
  };

  const shown = visible || item.value.length <= 30 ? item.value : `${item.value.slice(0, 20)}…${item.value.slice(-10)}`;

  return (
    <div>
      <p className="text-xs font-medium text-gray-600 mb-1">{item.label}</p>
      <div className="relative">
        <div className="bg-gray-900 text-gray-100 p-3 rounded-lg font-mono text-xs break-all pr-20">{shown}</div>
        <div className="absolute top-1.5 right-1.5 flex gap-1">
          {item.hidden && (
            <button
              type="button"
              onClick={() => setVisible(!visible)}
              className="p-1.5 rounded bg-gray-700 hover:bg-gray-600 text-gray-300 transition-colors"
              title={visible ? 'Hide' : 'Show all'}
            >
              {visible ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="p-1.5 rounded bg-gray-700 hover:bg-gray-600 text-gray-300 transition-colors"
            title="Copy"
          >
            {copied ? <Check className="w-4 h-4 text-green-400" /> : <Copy className="w-4 h-4" />}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Secrets shown once: each with a copy button, and a "saved" tick before the user can go on. */
export default function SecretReveal({ secrets, onDone, doneLabel = 'Done' }: SecretRevealProps) {
  const [saved, setSaved] = useState(false);

  return (
    <div className="space-y-3">
      <div className="flex items-start gap-2 p-3 bg-amber-50 border border-amber-200 rounded-lg">
        <AlertTriangle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
        <div className="text-sm text-amber-800">
          <p className="font-medium">Save {secrets.length === 1 ? 'this' : 'these'} now.</p>
          <p>You will not see {secrets.length === 1 ? 'it' : 'them'} again. The tool does not keep secrets.</p>
        </div>
      </div>

      {secrets.map((s) => <SecretRow key={s.label} item={s} />)}

      <label className="flex items-center gap-2 text-sm text-gray-700">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="rounded border-gray-300" />
        I have saved {secrets.length === 1 ? 'it' : 'these'}
      </label>

      <div className="flex justify-end">
        <button
          type="button"
          onClick={onDone}
          disabled={!saved}
          className="px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {doneLabel}
        </button>
      </div>
    </div>
  );
}
