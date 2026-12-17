import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

interface ModalProps {
  open: boolean;
  title: string;
  /** Called on Esc, the X and a click outside; leave it out to make the dialog closable only from its own buttons. */
  onClose?: () => void;
  children: ReactNode;
  wide?: boolean;
}

/** The modal shell of ConfirmDialog, for dialogs with their own content. */
export default function Modal({ open, title, onClose, children, wide }: ModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    if (open) dialogRef.current?.showModal();
    else dialogRef.current?.close();
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      className="fixed inset-0 z-50 bg-transparent"
      onCancel={(e) => {
        e.preventDefault();
        onClose?.();
      }}
    >
      <div className="fixed inset-0 bg-black/40" onClick={onClose} />
      <div
        className={`fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 bg-white rounded-xl shadow-xl p-6 w-full max-h-[90vh] overflow-y-auto z-10 ${
          wide ? 'max-w-xl' : 'max-w-md'
        }`}
      >
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-semibold text-lg">{title}</h3>
          {onClose && (
            <button onClick={onClose} className="text-gray-400 hover:text-gray-600" aria-label="Close">
              <X className="w-5 h-5" />
            </button>
          )}
        </div>
        {children}
      </div>
    </dialog>
  );
}
