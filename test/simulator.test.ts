import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { SimulatedWhatsApp } from '../src/integrations/whatsapp-sim';
import { localizeWaLinks, simulatorEnabled } from '../src/services/simulator';

describe('simulator', () => {
  it('is a 404 outside local mode (the test env is not local)', async () => {
    expect((await SELF.fetch('http://localhost/dev/chat')).status).toBe(404);
    expect((await SELF.fetch('http://localhost/dev/chat/messages?phone=1')).status).toBe(404);
  });

  it('answers only for ENVIRONMENT=local on localhost', () => {
    const req = (u: string) => new Request(u);
    expect(simulatorEnabled(req('http://localhost:8787/dev/chat'), 'local')).toBe(true);
    expect(simulatorEnabled(req('http://127.0.0.1:8787/dev/chat'), 'local')).toBe(true);
    expect(simulatorEnabled(req('http://[::1]:8787/dev/chat'), 'local')).toBe(true);
    expect(simulatorEnabled(req('https://bandaproperty.in/dev/chat'), 'local')).toBe(false);
    expect(simulatorEnabled(req('http://localhost:8787/dev/chat'), 'dev')).toBe(false);
    expect(simulatorEnabled(req('http://localhost:8787/dev/chat'), 'production')).toBe(false);
  });

  it('records sends and serves uploaded media', async () => {
    const wa = new SimulatedWhatsApp(env.DB, env.MEDIA);
    await wa.send('919800000001', { kind: 'text', body: 'Namaste' });
    await wa.send('919800000001', { kind: 'buttons', body: 'Visit?', buttons: [{ id: 'v:yes', title: 'Haan' }] });
    const rows = await env.DB.prepare(`SELECT direction, kind, body FROM sim_messages WHERE phone = ? ORDER BY created_at, rowid`).bind('919800000001').all<{ direction: string; kind: string; body: string }>();
    expect(rows.results.map((r) => [r.direction, r.kind])).toEqual([
      ['out', 'text'],
      ['out', 'buttons'],
    ]);
    expect(JSON.parse(rows.results[1]!.body).buttons[0].id).toBe('v:yes');

    await env.MEDIA.put('sim/m_1', new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: 'audio/ogg' } });
    const media = await wa.download('m_1');
    expect(media.mime).toBe('audio/ogg');
    expect(new Uint8Array(media.body)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it('points site WhatsApp links at the simulator', () => {
    const html = '<a href="https://wa.me/910000000000?text=Hi%20%5Bweb%5D">x</a><a href="https://wa.me/910000000000">y</a><a href="https://wa.me/911111111111">z</a>';
    expect(localizeWaLinks(html, '910000000000')).toBe('<a href="/dev/chat?text=Hi%20%5Bweb%5D">x</a><a href="/dev/chat">y</a><a href="https://wa.me/911111111111">z</a>');
  });
});
