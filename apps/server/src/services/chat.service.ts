import { cleanText } from '@trustedpayer/shared';
import type { Db } from '../db.js';
import { publish } from './realtime.js';

export interface PostedMessage {
  id: string;
  disputeId: string;
  senderRole: string;
  senderName: string | null;
  text: string | null;
  isSystem: boolean;
  isNodal: boolean;
  isFile: boolean;
  fileNote: string | null;
  files: { id: string; fileName: string; mimeType: string; size: number; sha256: string; url: string }[];
  createdAt: string;
}

export interface PostMessageInput {
  disputeId: string;
  senderRole: 'buyer' | 'seller' | 'admin' | 'system';
  senderId?: string | null;
  senderName?: string | null;
  text?: string | null;
  isSystem?: boolean;
  /** Full-width state-transition card rather than a chat bubble. */
  isNodal?: boolean;
  fileIds?: string[];
  fileNote?: string | null;
}

/**
 * The single write path for the dispute thread. Attachment-only messages store `text: null`
 * (master prompt §5) and every consumer treats that as "render the attachments".
 */
export async function postMessage(db: Db, input: PostMessageInput): Promise<PostedMessage> {
  const fileIds = input.fileIds ?? [];
  const text = input.text == null ? null : cleanText(input.text, 8000) || null;

  const message = await db.message.create({
    data: {
      disputeId: input.disputeId,
      senderRole: input.senderRole,
      senderId: input.senderId ?? null,
      text,
      isSystem: input.isSystem ?? input.senderRole === 'system',
      isNodal: input.isNodal ?? false,
      isFile: fileIds.length > 0,
      fileNote: input.fileNote ? cleanText(input.fileNote, 500) : null,
      ...(fileIds.length ? { files: { connect: fileIds.map((id) => ({ id })) } } : {}),
    },
    include: { files: true, sender: { select: { name: true } } },
  });

  const dto: PostedMessage = {
    id: message.id,
    disputeId: message.disputeId,
    senderRole: message.senderRole,
    senderName: message.sender?.name ?? input.senderName ?? null,
    text: message.text,
    isSystem: message.isSystem,
    isNodal: message.isNodal,
    isFile: message.isFile,
    fileNote: message.fileNote,
    files: message.files.map((f) => ({
      id: f.id,
      fileName: f.fileName,
      mimeType: f.mimeType,
      size: f.size,
      sha256: f.sha256,
      url: `/api/v1/files/${f.id}`,
    })),
    createdAt: message.createdAt.toISOString(),
  };

  publish({ disputeId: input.disputeId, event: 'message.created', payloadFor: () => dto });
  return dto;
}

/**
 * Shorthand for the `[TAG] …` transition lines the engine narrates itself with. These are the
 * copy strings in `packages/shared/strings.ts` — never assembled ad hoc at the call site.
 */
export const sys = (db: Db, disputeId: string, text: string, nodal = true): Promise<PostedMessage> =>
  postMessage(db, { disputeId, senderRole: 'system', text, isSystem: true, isNodal: nodal });
