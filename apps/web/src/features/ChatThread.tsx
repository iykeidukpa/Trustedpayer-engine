import type { DisputeDTO, MessageDTO } from '@trustedpayer/shared';
import clsx from 'clsx';
import { useEffect, useRef } from 'react';
import { api } from '../lib/api';
import { clockTime, dayLabel, fileSize } from '../lib/format';

/**
 * The dispute thread. Three kinds of bubble:
 *  - nodal system cards: full-width state transitions, the audit narrative of the case;
 *  - plain system notes;
 *  - party messages, which may be attachment-only (`text === null`).
 */
export function ChatThread({ messages, dispute }: { messages: MessageDTO[]; dispute: DisputeDTO }) {
  const endRef = useRef<HTMLDivElement>(null);
  const count = messages.length;

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [count]);

  let lastDay = '';

  return (
    <div className="space-y-3">
      {messages.map((message) => {
        const day = dayLabel(message.createdAt);
        const showDay = day !== lastDay;
        lastDay = day;

        return (
          <div key={message.id}>
            {showDay && (
              <div className="my-4 flex items-center gap-3">
                <span className="h-px flex-1 bg-ink-200" />
                <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-400">{day}</span>
                <span className="h-px flex-1 bg-ink-200" />
              </div>
            )}
            <MessageBubble message={message} dispute={dispute} />
          </div>
        );
      })}
      <div ref={endRef} />
    </div>
  );
}

function MessageBubble({ message, dispute }: { message: MessageDTO; dispute: DisputeDTO }) {
  if (message.isNodal) return <NodalCard message={message} />;

  if (message.isSystem) {
    return (
      <p className="mx-auto max-w-md text-center text-xs leading-relaxed text-ink-500">
        {message.text}
        <span className="ml-2 text-ink-400">{clockTime(message.createdAt)}</span>
      </p>
    );
  }

  const mine = message.senderRole === dispute.viewerRole;
  const isAdmin = message.senderRole === 'admin';

  return (
    <div className={clsx('flex', mine ? 'justify-end' : 'justify-start')}>
      <div className={clsx('max-w-[85%] space-y-1.5 sm:max-w-[70%]')}>
        {!mine && (
          <p className="px-1 text-[11px] font-semibold uppercase tracking-wide text-ink-400">
            {isAdmin ? 'Platform admin' : message.senderName ?? message.senderRole}
          </p>
        )}
        <div
          className={clsx(
            'rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed shadow-sm',
            isAdmin
              ? 'border border-warn-400/50 bg-warn-400/10 text-ink-800'
              : mine
                ? 'bg-brand-700 text-white'
                : 'border border-ink-200 bg-white text-ink-800',
          )}
        >
          {message.text && <p className="whitespace-pre-wrap break-words">{message.text}</p>}

          {message.files.length > 0 && (
            <div className={clsx('space-y-1.5', message.text && 'mt-2')}>
              {message.fileNote && (
                <p className={clsx('text-xs italic', mine ? 'text-brand-100' : 'text-ink-500')}>{message.fileNote}</p>
              )}
              {message.files.map((file) => (
                <a
                  key={file.id}
                  href={api.platform.fileUrl(file.id)}
                  target="_blank"
                  rel="noreferrer"
                  className={clsx(
                    'flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium transition-colors',
                    mine ? 'bg-brand-800/60 text-brand-50 hover:bg-brand-900/60' : 'bg-ink-100 text-ink-700 hover:bg-ink-200',
                  )}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className="h-4 w-4 shrink-0">
                    <path d="M14 3v5h5M14 3l5 5v11a2 2 0 01-2 2H7a2 2 0 01-2-2V5a2 2 0 012-2h7z" />
                  </svg>
                  <span className="min-w-0 flex-1 truncate">{file.fileName}</span>
                  <span className={mine ? 'text-brand-200' : 'text-ink-400'}>{fileSize(file.size)}</span>
                </a>
              ))}
            </div>
          )}

          <p className={clsx('mt-1 text-right text-[10px]', mine ? 'text-brand-200' : 'text-ink-400')}>
            {clockTime(message.createdAt)}
          </p>
        </div>
      </div>
    </div>
  );
}

/** Full-width transition card. These are the moments the case turns on. */
function NodalCard({ message }: { message: MessageDTO }) {
  return (
    <div className="rounded-xl border-l-4 border-brand-600 bg-white px-4 py-3 shadow-sm">
      <div className="mb-1 flex items-center gap-2">
        <span className="grid h-4 w-4 place-items-center rounded-full bg-brand-600">
          <svg viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="3.5" className="h-2.5 w-2.5">
            <path d="M5 13l4 4L19 7" />
          </svg>
        </span>
        <span className="text-[11px] font-bold uppercase tracking-wider text-brand-700">System</span>
        <span className="ml-auto text-[11px] text-ink-400">{clockTime(message.createdAt)}</span>
      </div>
      <p className="whitespace-pre-wrap text-sm leading-relaxed text-ink-700">{message.text}</p>
    </div>
  );
}
