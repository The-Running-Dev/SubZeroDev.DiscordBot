import { ButtonStyle, ComponentType, type RESTPatchAPIWebhookWithTokenMessageJSONBody } from 'discord-api-types/v10';
import type { OutgoingMessage } from './views.ts';

/** Discord takes no more characters in one message. */
const longestText = 2000;
const buttonsInRow = 5;

type Choice = NonNullable<OutgoingMessage['choices']>[number];

function emojiOf({ emoji }: Choice): { emoji?: { name: string; id?: string; animated?: boolean } } {
  if (emoji === undefined) return {};
  const own = /^<(a?):(\w+):(\d+)>$/.exec(emoji);
  return { emoji: own ? { name: own[2]!, id: own[3]!, animated: own[1] === 'a' } : { name: emoji } };
}

function componentsFor({ choices = [], menu }: OutgoingMessage): NonNullable<RESTPatchAPIWebhookWithTokenMessageJSONBody['components']> {
  if (menu) {
    return [{ type: ComponentType.ActionRow, components: [{
      type: ComponentType.StringSelect, custom_id: menu.id, min_values: 0, max_values: menu.one ? 1 : choices.length,
      options: choices.map((c) => ({ value: c.id, label: c.label, ...emojiOf(c) })),
    }] }];
  }
  return Array.from({ length: Math.ceil(choices.length / buttonsInRow) }, (_, row) => ({
    type: ComponentType.ActionRow,
    components: choices.slice(row * buttonsInRow, (row + 1) * buttonsInRow).map((c) => ({
      type: ComponentType.Button, custom_id: c.id, label: c.label, style: c.danger ? ButtonStyle.Danger : ButtonStyle.Secondary, ...emojiOf(c),
    })),
  }));
}

const fileNote = '\n… The rest is in the attached file.';
const refusedNote = '\n… The rest is missing, because I may not attach files here.';

/** Cuts after a whole line, so that the note still fits. */
function cut(text: string, note: string): string {
  if (text.length + note.length <= longestText) return text + note;
  const room = text.slice(0, longestText - note.length + 1);
  const lineEnd = room.lastIndexOf('\n');
  // Without a line to end at, half of a surrogate pair must not be left behind.
  return (lineEnd > 0 ? room.slice(0, lineEnd) : room.slice(0, -1).replace(/[\uD800-\uDBFF]$/, '')) + note;
}

/** What does not fit in one message is cut after a whole line, and attached as a file. `inFile` is the same text as a file should show it. */
export function fitMessage(text: string, inFile = text): OutgoingMessage {
  if (text.length <= longestText) return { text };
  return { text: cut(text, fileNote), file: { name: 'details.txt', text: inFile } };
}

/** The same message for a place where Discord refuses the file. It says that something is missing. */
export function withoutFile({ text, choices = [] }: OutgoingMessage): OutgoingMessage {
  const reasons = choices.flatMap((c) => (c.needsFile === undefined ? [] : [` ${c.needsFile}`]));
  const start = text.endsWith(fileNote) ? text.slice(0, -fileNote.length) : text;
  return { text: cut(start, refusedNote + reasons.join('')), choices: choices.filter((c) => c.needsFile === undefined) };
}

/** `edits` tells that an earlier message is replaced, whose file would stay otherwise. */
export function requestFor(m: OutgoingMessage, edits: boolean): { body: RESTPatchAPIWebhookWithTokenMessageJSONBody; files?: { name: string; data: Buffer; contentType: string }[] } {
  return {
    body: {
      content: m.text,
      allowed_mentions: { parse: [], ...(m.mention === undefined ? {} : { users: [m.mention] }) },
      components: componentsFor(m),
      ...(m.file ? { attachments: [{ id: 0, filename: m.file.name }] } : edits ? { attachments: [] } : {}),
    },
    ...(m.file ? { files: [{ name: m.file.name, data: Buffer.from(m.file.text), contentType: 'text/plain; charset=utf-8' }] } : {}),
  };
}
