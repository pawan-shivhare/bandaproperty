import { describe, expect, it } from 'vitest';
import { hmacSha256Hex } from '../src/core/http';
import { parseWebhook, templateSafe, verifySignature, WhatsAppCloudClient } from '../src/integrations/whatsapp-cloud';

const envelope = (field: string, value: object, phoneNumberId = '1234567890') => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'waba', changes: [{ field, value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, ...value } }] }],
});

describe('webhook signature', () => {
  it('accepts only the right HMAC', async () => {
    const body = '{"a":1}';
    const sig = `sha256=${await hmacSha256Hex('secret', body)}`;
    expect(await verifySignature('secret', body, sig)).toBe(true);
    expect(await verifySignature('other', body, sig)).toBe(false);
    expect(await verifySignature('secret', body + ' ', sig)).toBe(false);
    expect(await verifySignature('secret', body, null)).toBe(false);
  });
});

describe('webhook parsing', () => {
  it('normalises text, voice, image, buttons, location and ad referrals', () => {
    const events = parseWebhook(
      envelope('messages', {
        contacts: [{ wa_id: '919812345678', profile: { name: 'Amit' } }],
        messages: [
          { id: 'w1', from: '919812345678', timestamp: '1765100000', type: 'text', text: { body: 'Namaste [BP-002 · fb]' } },
          { id: 'w2', from: '919812345678', timestamp: '1765100001', type: 'audio', audio: { id: 'm1', mime_type: 'audio/ogg; codecs=opus', voice: true } },
          { id: 'w3', from: '919812345678', timestamp: '1765100002', type: 'image', image: { id: 'm2', mime_type: 'image/jpeg', caption: 'yeh dekho' } },
          { id: 'w4', from: '919812345678', timestamp: '1765100003', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'act:ab12:yes', title: 'Haan ✅' } } },
          { id: 'w5', from: '919812345678', timestamp: '1765100004', type: 'location', location: { latitude: 25.47, longitude: 80.33, name: 'Banda' } },
          {
            id: 'w6',
            from: '919812345678',
            timestamp: '1765100005',
            type: 'text',
            text: { body: 'Is this available?' },
            referral: { source_type: 'ad', source_id: '120200', source_url: 'https://fb.me/x', headline: 'Plot', ctwa_clid: 'clid1' },
          },
        ],
      }),
      '1234567890',
    );
    expect(events).toHaveLength(6);
    expect(events[0]).toMatchObject({ kind: 'message', from: '919812345678', profileName: 'Amit', type: 'text', text: 'Namaste [BP-002 · fb]', at: 1765100000000 });
    expect(events[1]).toMatchObject({ type: 'audio', media: { id: 'm1', voice: true } });
    expect(events[2]).toMatchObject({ type: 'image', text: 'yeh dekho', media: { id: 'm2', mime: 'image/jpeg' } });
    expect(events[3]).toMatchObject({ type: 'button', buttonId: 'act:ab12:yes', text: 'Haan ✅' });
    expect(events[4]).toMatchObject({ type: 'location', location: { lat: 25.47, lng: 80.33, name: 'Banda' } });
    expect(events[5]).toMatchObject({ referral: { sourceType: 'ad', sourceId: '120200', ctwaClid: 'clid1' } });
  });

  it('parses coexistence echoes and delivery statuses, and ignores other numbers', () => {
    const echo = parseWebhook(
      envelope('smb_message_echoes', { message_echoes: [{ id: 'e1', from: '917985720515', to: '919812345678', timestamp: '1765100000', type: 'text', text: { body: 'Kal aa jaiye' } }] }),
      '1234567890',
    );
    expect(echo).toEqual([{ kind: 'echo', id: 'e1', to: '919812345678', at: 1765100000000, type: 'text', text: 'Kal aa jaiye' }]);

    const status = parseWebhook(
      envelope('messages', { statuses: [{ id: 'wamid.x', status: 'failed', timestamp: '1765100000', recipient_id: '919812345678', errors: [{ code: 131047, title: 'Re-engagement message' }] }] }),
    );
    expect(status[0]).toMatchObject({ kind: 'status', status: 'failed', error: '131047: Re-engagement message' });

    expect(parseWebhook(envelope('messages', { messages: [{ id: 'x', from: '91', type: 'text', text: { body: 'hi' } }] }, 'other'), '1234567890')).toEqual([]);
  });
});

describe('cloud api client', () => {
  it('sends the right payloads and downloads media in two steps', async () => {
    const calls: { url: string; body?: any; auth?: string }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: init.body ? JSON.parse(init.body as string) : undefined, auth: (init.headers as Record<string, string>).authorization });
      if (url.startsWith('https://lookaside')) return new Response(new Uint8Array([1, 2, 3]));
      if (url.endsWith('/m1')) return Response.json({ url: 'https://lookaside.fbsbx.com/m1', mime_type: 'audio/ogg' });
      return Response.json({ messages: [{ id: 'wamid.ok' }] });
    }) as unknown as typeof fetch;
    const wa = new WhatsAppCloudClient({ token: 'tok', phoneNumberId: 'PN', version: 'v26.0', fetch: fetcher });

    expect(await wa.send('919812345678', { kind: 'buttons', body: 'Confirm?', buttons: [{ id: 'act:1:yes', title: 'Haan ✅ bilkul theek hai' }] })).toEqual({ id: 'wamid.ok' });
    await wa.send('919812345678', { kind: 'contact', name: 'Rajaram Shivhare', phone: '917985720515' });
    await wa.sendTemplate('919999999999', 'owner_alert', 'en', ['Line one\nLine two']);
    const file = await wa.download('m1');

    expect(calls[0]!.url).toBe('https://graph.facebook.com/v26.0/PN/messages');
    expect(calls[0]!.auth).toBe('Bearer tok');
    expect(calls[0]!.body.interactive.action.buttons[0].reply).toEqual({ id: 'act:1:yes', title: 'Haan ✅ bilkul theek' });
    expect(calls[1]!.body.contacts[0].phones[0]).toEqual({ phone: '+917985720515', type: 'WORK', wa_id: '917985720515' });
    expect(calls[2]!.body.template.components[0].parameters[0].text).toBe('Line one · Line two');
    expect(new Uint8Array(file.body)).toEqual(new Uint8Array([1, 2, 3]));
    expect(file.mime).toBe('audio/ogg');
    expect(calls[4]!.auth).toBe('Bearer tok'); // media download also needs the token
  });

  it('makes template text safe', () => {
    expect(templateSafe('a\n\nb\tc     d')).toBe('a · b · c   d');
  });
});
