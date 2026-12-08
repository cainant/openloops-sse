import type { ActorLike } from 'nanosaas/common';
import type {
  ActivityListener,
  Agent,
  AgentRunResult,
} from 'openloops/core';

export type ChatRunParams = Parameters<Agent['run']>[0];
export type ChatRunResult = Awaited<ReturnType<Agent['run']>>;
export type { AgentRunResult };

export interface AgentLike {
  run(props: ChatRunParams): Promise<ChatRunResult>;
  onActivity(listener: ActivityListener): () => void;
  stopAgent(): void;
}

export type WebHandler = (request: Request) => Promise<Response>;

export type AuthorizeFn<TActor extends ActorLike = ActorLike> = (
  request: Request,
) => Promise<TActor | null | undefined> | TActor | null | undefined;

export type InterruptExecutionFn<TActor extends ActorLike = ActorLike> = (
  chatId: string,
  actor: TActor,
) => Promise<void>;

export type HandlerErrorHook<TActor extends ActorLike = ActorLike> = (
  error: unknown,
  context: { request: Request; actor?: TActor; chatId?: string; phase: string },
) => void | Promise<void>;
