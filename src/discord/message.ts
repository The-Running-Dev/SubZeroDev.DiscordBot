import { ButtonStyle, ComponentType, type RESTPatchAPIWebhookWithTokenMessageJSONBody } from 'discord-api-types/v10';
import type { OutgoingMessage } from './views.ts';

/** Discord takes no more characters in one message. */
const longestText = 2000;
const buttonsInRow = 5;

/** What does not fit in one message is cut after a whole line, and attached as a file. `inFile` is the same text as a file should show it. */
export function fitMessage(text: string, inFile = text): OutgoingMessage {
  if (text.length <= longestText) return { text };
  const note = '\n… The rest is in the attached file.';
  const room = text.slice(0, longestText - note.length + 1);
  const lineEnd = room.lastIndexOf('\n');
  // Without a line to end at, half of a surrogate pair must not be left behind.
  const start = lineEnd > 0 ? room.slice(0, lineEnd) : room.slice(0, -1).replace(/[\uD800-\uDBFF]$/, '');
  return { text: start + note, file: { name: 'details.txt', text: inFile } };
}

/** `edits` tells that an earlier message is replaced, whose file would stay otherwise. */
export function requestFor(m: OutgoingMessage, edits: boolean): { body: RESTPatchAPIWebhookWithTokenMessageJSONBody; files?: { name: string; data: Buffer; contentType: string }[] } {
  const choices = m.choices ?? [];
  return {
    body: {
      content: m.text,
      allowed_mentions: { parse: [] },
      components: Array.from({ length: Math.ceil(choices.length / buttonsInRow) }, (_, row) => ({
        type: ComponentType.ActionRow,
        components: choices.slice(row * buttonsInRow, (row + 1) * buttonsInRow).map((c) => ({
          type: ComponentType.Button, custom_id: c.id, label: c.label, style: c.danger ? ButtonStyle.Danger : ButtonStyle.Secondary,
        })),
      })),
      ...(m.file ? { attachments: [{ id: 0, filename: m.file.name }] } : edits ? { attachments: [] } : {}),
    },
    ...(m.file ? { files: [{ name: m.file.name, data: Buffer.from(m.file.text), contentType: 'text/plain; charset=utf-8' }] } : {}),
  };
}
