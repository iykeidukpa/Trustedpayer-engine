import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { DisputeDTO } from '@trustedpayer/shared';
import { useRef, useState, type FormEvent } from 'react';
import { useToast } from '../components/Toast';
import { api, errorMessage } from '../lib/api';
import { fileSize } from '../lib/format';

export function Composer({ dispute }: { dispute: DisputeDTO }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);

  const send = useMutation({
    mutationFn: async () => {
      if (files.length > 0) return api.disputes.postAttachment(dispute.id, files, { text: text.trim() || undefined });
      return api.disputes.postMessage(dispute.id, { text: text.trim() });
    },
    onSuccess: () => {
      setText('');
      setFiles([]);
      if (fileInput.current) fileInput.current.value = '';
      queryClient.invalidateQueries({ queryKey: ['messages', dispute.id] });
      queryClient.invalidateQueries({ queryKey: ['dispute', dispute.id] });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  if (!dispute.capabilities.canMessage) {
    return (
      <div className="rounded-xl border border-ink-200 bg-ink-100 px-4 py-3 text-center text-xs text-ink-500">
        {dispute.capabilities.tier3Locked
          ? 'Messaging is frozen while this case is with the arbitrator. Use the evidence vault to submit material.'
          : 'This case is closed to new messages.'}
      </div>
    );
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim() && files.length === 0) return;
    send.mutate();
  };

  return (
    <form onSubmit={submit} className="space-y-2">
      {files.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {files.map((file, i) => (
            <li key={`${file.name}-${i}`} className="flex items-center gap-2 rounded-lg bg-ink-100 px-2.5 py-1.5 text-xs text-ink-700">
              <span className="max-w-40 truncate">{file.name}</span>
              <span className="text-ink-400">{fileSize(file.size)}</span>
              <button
                type="button"
                aria-label={`Remove ${file.name}`}
                className="text-ink-400 hover:text-alert-600"
                onClick={() => setFiles(files.filter((_, idx) => idx !== i))}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="flex items-end gap-2">
        <button
          type="button"
          onClick={() => fileInput.current?.click()}
          className="grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-ink-200 bg-white text-ink-500 hover:bg-ink-50"
          aria-label="Attach files"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-5 w-5">
            <path d="M21 12.5L12.5 21a5 5 0 01-7-7L14 5.5a3.5 3.5 0 015 5L10.5 19a2 2 0 01-3-3L15 8.5" />
          </svg>
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => setFiles([...files, ...Array.from(e.target.files ?? [])].slice(0, 10))}
        />

        <textarea
          className="input max-h-40 min-h-11 resize-none py-3"
          rows={1}
          placeholder="Write a message…"
          value={text}
          maxLength={4000}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              submit(e);
            }
          }}
        />

        <button
          type="submit"
          disabled={send.isPending || (!text.trim() && files.length === 0)}
          className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-brand-700 text-white disabled:opacity-40"
          aria-label="Send message"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-5 w-5">
            <path d="M4 12l16-8-6 16-2.5-6L4 12z" />
          </svg>
        </button>
      </div>
    </form>
  );
}
