import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { hmacSha256Hex } from '../src/core/http';
import type { ConversationDO } from '../src/services/messaging/conversation-do';
import { FakeWhatsApp, say, ScriptedProvider } from './helpers';

const URL_BASE = 'https://test.bandaproperty.local/webhooks/whatsapp';

async function post(payload: unknown, secret = 'test-app-secret') {
  const body = JSON.stringify(payload);
  return SELF.fetch(URL_BASE, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${await hmacSha256Hex(secret, body)}` },
    body,
  });
}

const textMessage = (from: string, id: string, body: string) => ({
  object: 'whatsapp_business_account',
  entry: [
    {
      changes: [
        {
          field: 'messages',
          value: {
            metadata: { phone_number_id: '1234567890' },
            contacts: [{ wa_id: from, profile: { name: 'Ravi' } }],
            messages: [{ id, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body } }],
          },
        },
      ],
    },
  ],
});

describe('whatsapp webhook', () => {
  it('answers the verification handshake only with the right token', async () => {
    const ok = await SELF.fetch(`${URL_BASE}?hub.mode=subscribe&hub.verify_token=test-verify-token&hub.challenge=42`);
    expect(await ok.text()).toBe('42');
    const bad = await SELF.fetch(`${URL_BASE}?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42`);
    expect(bad.status).toBe(403);
  });

  it('rejects unsigned or wrongly signed posts', async () => {
    expect((await SELF.fetch(URL_BASE, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await post(textMessage('919866666666', 'wamid.bad', 'hi'), 'wrong-secret')).status).toBe(401);
  });

  it('queues the message in the chat Durable Object and replies when the timer fires', async () => {
    const from = '919877777777';
    expect((await post(textMessage(from, 'wamid.hook1', 'Banda mein plot chahiye'))).status).toBe(200);
    expect((await post(textMessage(from, 'wamid.hook1', 'Banda mein plot chahiye'))).status).toBe(200); // Meta retry

    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(from));
    const wa = new FakeWhatsApp();
    const groq = new ScriptedProvider([say('Namaste! Main Rajaram ji ka digital assistant hoon. Budget kitna hai?')]);
    await runInDurableObject(stub, async (instance: ConversationDO, state) => {
      expect(await state.storage.get('pending')).toHaveLength(1);
      expect(await state.storage.getAlarm()).not.toBeNull();
      instance.appOptions = { wa, llmProviders: { groq } };
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(wa.textsTo(from)).toEqual(['Namaste! Main Rajaram ji ka digital assistant hoon. Budget kitna hai?']);
    await runInDurableObject(stub, async (_i: ConversationDO, state) => {
      expect(await state.storage.get('pending')).toEqual([]);
      expect(await state.storage.get('history')).toHaveLength(2);
    });
  });
});
