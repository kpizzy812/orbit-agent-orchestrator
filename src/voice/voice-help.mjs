// A short note for the agent when the owner talks about voice and it is not fully set up: agents work in project
// folders and cannot know how this bot is configured. Costs nothing for other prompts.
import { existsSync } from 'node:fs';
import { data, t } from '../i18n.mjs';
import { appPath } from '../paths.mjs';
import { FISH_KEYS_URL, GROQ_KEYS_URL } from './voice-setup.mjs';

const TOPIC = /\b(?:voices?|speech|microphone|transcri\w+|stt|tts|groq|fish audio)\b/i;

export function voiceHelpNote(text, status, doc = appPath('docs', 'voice-setup.md')) {
  const topic = String(text || '');
  if ((status.stt && status.fish) || !(TOPIC.test(topic) || data('voice.help.topic', TOPIC).test(topic))) return '';
  return t('[BOT NOTE: voice in this Telegram bot. Understanding voice messages: {stt}. Answering by voice: {fish}. If the user asks to turn it on: they open the private chat with the bot, /settings → Voice, tap the paste button and send the key there - a free Groq key ({groqUrl}) for voice messages, a Fish Audio key ({fishUrl}) for voice answers. The bot checks and saves the key itself, no restart. Never ask for keys in this conversation, do not edit .env and do not open the key file.{doc}]', {
    stt: status.stt ? 'on' : 'off', fish: status.fish ? 'on' : 'off', groqUrl: GROQ_KEYS_URL, fishUrl: FISH_KEYS_URL,
    doc: existsSync(doc) ? ` ${doc}` : '',
  });
}
