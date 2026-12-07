/**
 * One Durable Object per WhatsApp number. It keeps that chat's state and makes sure messages from
 * one person are answered one batch at a time, in order. The alarm is the debounce timer.
 */
import { DurableObject } from 'cloudflare:workers';
import { createApp, type AppOptions } from '../../app';
import type { Env } from '../../core/env';
import { ConversationEngine } from './engine';
import { StorageState } from './state';
import type { EchoMessage, InboundMessage } from './types';

export class ConversationDO extends DurableObject<Env> {
  /** Tests swap WhatsApp and LLM providers for fakes through this. */
  appOptions: AppOptions = {};

  private engine(): ConversationEngine {
    const app = createApp(this.env, { defer: (p) => this.ctx.waitUntil(p), ...this.appOptions });
    return new ConversationEngine(app, new StorageState(this.ctx.storage));
  }

  async ingest(event: InboundMessage | EchoMessage): Promise<void> {
    const { runAt } = await this.engine().ingest(event);
    if (runAt !== undefined) await this.ctx.storage.setAlarm(runAt);
  }

  async setMode(phone: string, mode: 'bot' | 'human', hours?: number): Promise<void> {
    await this.engine().setMode(phone, mode, hours);
  }

  override async alarm(): Promise<void> {
    const { retryAt } = await this.engine().run();
    if (retryAt !== undefined) await this.ctx.storage.setAlarm(retryAt);
  }
}
