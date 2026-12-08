import { ObjectId } from 'mongodb';
import { AgentStatus } from 'openloops/core';
import { Chat, ChatMessage, type ChatProps } from 'openloops/chats';
import { McpServer, buildManifest, type McpServerProps } from 'openloops/mcps';
import type { SpendingQuotaStatus } from 'openloops/quotas';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HEADER_MASK,
  DEFAULT_PUBLIC_ERROR_MESSAGE,
  MAX_ITERATIONS_ERROR_MESSAGE,
  maskHeaders,
  toPublicChat,
  toPublicError,
  toPublicMcpServer,
  toPublicMessage,
  toPublicSpendingQuota,
} from '../src';

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      collectStrings(v, out);
    }
  }
  return out;
}

function collectKeys(value: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      collectKeys(v, out);
    }
  }
  return out;
}

describe('maskHeaders', () => {
  it('masks all values while preserving keys and never mutating the input', () => {
    const original = {
      Authorization: 'Bearer super-secret-token-12345',
      'X-Api-Key': 'sk-live-abcdef',
    };

    const masked = maskHeaders(original);

    expect(masked).toEqual({
      Authorization: DEFAULT_HEADER_MASK,
      'X-Api-Key': DEFAULT_HEADER_MASK,
    });
    expect(original.Authorization).toBe('Bearer super-secret-token-12345');
  });

  it('supports custom mask strings and handles empty or nullish inputs', () => {
    expect(maskHeaders({ 'X-Token': 'abc' }, { mask: '[REDACTED]' })).toEqual({
      'X-Token': '[REDACTED]',
    });
    expect(maskHeaders(undefined)).toEqual({});
    expect(maskHeaders(null)).toEqual({});
    expect(maskHeaders({})).toEqual({});
  });
});

describe('toPublicError and toPublicSpendingQuota', () => {
  it('redacts internal error messages while preserving safe LLM and quota messages', () => {
    const internal = toPublicError({
      code: 'AGENT_RUN_FAILED',
      message: 'connect ECONNREFUSED 10.20.30.40:27017',
      isRetryable: true,
    });
    expect(internal).toEqual({
      code: 'AGENT_RUN_FAILED',
      message: DEFAULT_PUBLIC_ERROR_MESSAGE,
      isRetryable: true,
    });

    const maxIter = toPublicError({
      code: 'AGENT_MAX_ITERATIONS_REACHED',
      message: 'The agent loop "internal-agi-v2" reached the limit of 50 iterations',
      isRetryable: false,
    });
    expect(maxIter).toEqual({
      code: 'AGENT_MAX_ITERATIONS_REACHED',
      message: MAX_ITERATIONS_ERROR_MESSAGE,
      isRetryable: false,
    });

    const rateLimit = toPublicError({
      code: 'LLM_RATE_LIMITED',
      message: 'Too many requests, try again shortly.',
      isRetryable: true,
      timestamp: new Date('2026-12-01T10:00:00.000Z'),
    });
    expect(rateLimit).toEqual({
      code: 'LLM_RATE_LIMITED',
      message: 'Too many requests, try again shortly.',
      isRetryable: true,
      timestamp: '2026-12-01T10:00:00.000Z',
    });

    const custom = toPublicError(
      { code: 'AGENT_RUN_FAILED', message: 'raw details', isRetryable: false },
      (err) => ({
        code: String(err.code),
        message: `custom:${String(err.message)}`,
        isRetryable: false,
      }),
    );
    expect(custom.message).toBe('custom:raw details');
  });

  it('strips internal DB fields from SpendingQuotaStatus', () => {
    const rawQuota = {
      id: 'quota-db-id-999',
      name: 'Internal Enterprise Plan Quota',
      mode: 'hard',
      target: 'organization',
      window: 'month',
      currency: 'BRL',
      limit: 100,
      used: 42.5,
      limitUsd: 20,
      usedUsd: 8.5,
      percentage: 42.5,
      exhausted: false,
      expired: false,
      resetsAt: new Date('2027-01-01T00:00:00.000Z'),
    } as unknown as SpendingQuotaStatus;

    const pub = toPublicSpendingQuota(rawQuota);
    expect(pub).toEqual({
      exhausted: false,
      expired: false,
      percentage: 42.5,
      window: 'month',
      currency: 'BRL',
      limit: 100,
      used: 42.5,
      resetsAt: '2027-01-01T00:00:00.000Z',
    });

    const json = JSON.stringify(pub);
    for (const forbidden of ['quota-db-id-999', 'Internal Enterprise Plan Quota', 'limitUsd', 'usedUsd', 'target', 'mode']) {
      expect(json).not.toContain(forbidden);
    }
  });
});

describe('toPublicMessage', () => {
  it('serializes ChatMessage entities with strict allowlisted fields only', () => {
    const id = new ObjectId();
    const answerId = new ObjectId();
    const now = new Date('2026-12-01T10:00:00.000Z');
    const msg = ChatMessage.fromJSON({
      _id: id,
      ownerId: new ObjectId(),
      createdBy: new ObjectId(),
      role: 'assistant',
      content: 'Your invoice total is $42.',
      answerId,
      source: 'model',
      excludeFromContext: false,
      createdAt: now,
    });

    const pub = toPublicMessage(msg);

    expect(pub).toEqual({
      id: id.toHexString(),
      role: 'assistant',
      content: 'Your invoice total is $42.',
      answerId: answerId.toHexString(),
      source: 'model',
      createdAt: now.toISOString(),
    });
    expect(collectKeys(pub)).not.toContain('ownerId');
    expect(collectKeys(pub)).not.toContain('createdBy');
    expect(collectKeys(pub)).not.toContain('_id');
  });

  it('preserves harness source and excludeFromContext when true', () => {
    const pub = toPublicMessage({
      _id: 'msg-1',
      role: 'assistant',
      content: 'Blocked by guardrail',
      source: 'harness',
      excludeFromContext: true,
    });

    expect(pub).toEqual({
      id: 'msg-1',
      role: 'assistant',
      content: 'Blocked by guardrail',
      source: 'harness',
      excludeFromContext: true,
    });
  });
});

describe('toPublicChat', () => {
  it('sanitizes a full Chat entity and removes all internal fields and unsafe error text', () => {
    const chatId = new ObjectId();
    const ownerId = new ObjectId();
    const orgId = new ObjectId();
    const taskId = new ObjectId().toHexString();
    const errTime = new Date('2026-12-01T12:00:00.000Z');
    const createdAt = new Date('2026-12-01T11:00:00.000Z');
    const updatedAt = new Date('2026-12-01T12:01:00.000Z');

    const chat = Chat.fromJSON({
      _id: chatId,
      __v: 7,
      ownerId,
      organizationId: orgId,
      createdBy: ownerId,
      updatedBy: ownerId,
      createdAt,
      updatedAt,
      title: 'August expenses',
      state: {
        status: AgentStatus.FAILED,
        language: 'en',
        activeTaskId: taskId,
        stopRequested: true,
        lastError: {
          code: 'LLM_RATE_LIMITED',
          message: 'Rate limit reached. Try again shortly.',
          isRetryable: true,
          timestamp: errTime,
        },
      },
      settings: {
        loopName: 'agi',
        executionMode: 'interactive',
        modelProvider: 'anthropic',
        modelName: 'claude-haiku-5-5',
        thinkingEffort: 'medium',
        notifyOnCompletion: true,
        isPrivateSession: false,
      },
      messages: [
        {
          _id: new ObjectId(),
          role: 'user',
          content: 'Check August expenses',
          source: 'user',
        },
        {
          _id: new ObjectId(),
          role: 'assistant',
          content: 'Guardrail warning',
          source: 'harness',
          excludeFromContext: true,
        },
      ],
    });
    chat.state?.setCurrentActivity('Internal progress');
    chat.createTask('Should never leak');
    chat.addTrace({ node: 'reasoning_engine', reasoning: 'secret trace' });

    const pub = toPublicChat(chat);
    const json = JSON.stringify(pub);
    const keys = collectKeys(pub);

    expect(pub.id).toBe(chatId.toHexString());
    expect(pub.title).toBe('August expenses');
    expect(pub.state).toEqual({
      status: AgentStatus.FAILED,
      language: 'en',
      lastError: {
        code: 'LLM_RATE_LIMITED',
        message: 'Rate limit reached. Try again shortly.',
        isRetryable: true,
        timestamp: errTime.toISOString(),
      },
    });
    expect(pub.messages).toHaveLength(2);
    expect(pub.messages[1]?.source).toBe('harness');
    expect(pub.messages[1]?.excludeFromContext).toBe(true);
    expect(pub.settings).toBeUndefined();
    expect(pub.createdAt).toBe(createdAt.toISOString());
    expect(pub.updatedAt).toBe(updatedAt.toISOString());

    for (const forbidden of [
      'ownerId',
      'organizationId',
      'createdBy',
      'updatedBy',
      '__v',
      'activeTaskId',
      'stopRequested',
      'currentActivity',
      'tasks',
      'clearedFields',
      'pendingTraces',
      'loopName',
    ]) {
      expect(keys).not.toContain(forbidden);
    }
    expect(json).not.toContain(ownerId.toHexString());
    expect(json).not.toContain(orgId.toHexString());
    expect(json).not.toContain(taskId);
    expect(json).not.toContain('Should never leak');
    expect(json).not.toContain('secret trace');
    expect(json).not.toContain('Internal progress');
  });

  it('replaces AGENT_RUN_FAILED raw messages in chat.state.lastError', () => {
    const pub = toPublicChat({
      _id: 'chat-err',
      state: {
        status: AgentStatus.FAILED,
        lastError: {
          code: 'AGENT_RUN_FAILED',
          message: 'MongoServerSelectionError: 10.0.1.22:27017 timed out',
          isRetryable: true,
          timestamp: new Date('2026-12-01T12:00:00.000Z'),
        },
      },
      messages: [],
    });

    expect(pub.state.lastError?.code).toBe('AGENT_RUN_FAILED');
    expect(pub.state.lastError?.message).toBe(DEFAULT_PUBLIC_ERROR_MESSAGE);
    expect(JSON.stringify(pub)).not.toContain('10.0.1.22');
  });

  it('can filter excluded messages and expose safe settings without loopName', () => {
    const props = {
      _id: 'chat-123',
      state: { status: AgentStatus.IDLE },
      settings: {
        loopName: 'agi',
        executionMode: 'autonomous',
        modelProvider: 'openai',
        modelName: 'gpt-5-nano',
        thinkingEffort: 'high',
        notifyOnCompletion: false,
        isPrivateSession: true,
      },
      messages: [
        { role: 'user', content: 'Hi', source: 'user' },
        {
          role: 'assistant',
          content: 'Internal eval',
          source: 'harness',
          excludeFromContext: true,
        },
        { role: 'assistant', content: 'Hello!', source: 'model' },
      ],
      internalSecretField: 'do-not-leak',
    } as ChatProps & { internalSecretField: string };

    const pub = toPublicChat(props, {
      includeExcluded: false,
      includeSettings: true,
    });

    expect(pub.messages.map((m) => m.content)).toEqual(['Hi', 'Hello!']);
    expect(pub.settings).toEqual({
      executionMode: 'autonomous',
      modelProvider: 'openai',
      modelName: 'gpt-5-nano',
      thinkingEffort: 'high',
      notifyOnCompletion: false,
      isPrivateSession: true,
    });
    expect(JSON.stringify(pub)).not.toContain('do-not-leak');
    expect(JSON.stringify(pub)).not.toContain('loopName');
  });
});

describe('toPublicMcpServer', () => {
  const secretToken = 'super-secret-bearer-token-9999';
  const basicCreds = 'dXNlcjpwYXNzLXNlY3JldA==';
  const apiKey = 'sk-live-ultra-secret-8888';
  const querySecret = 'qs-secret-7777';
  const pathSecret = 'secret-path-token-123456';
  const basicPass = 'db-password-6666';
  const cipherText = 'ENC:v2:iv-cipher-tag-must-never-leak';
  const toolSecretInstruction = 'INTERNAL SYSTEM PROMPT: secret-instructions-4444';

  it('never leaks headers, headersCipher, history manifests, or URL credentials/paths', () => {
    const id = new ObjectId();
    const ownerId = new ObjectId();
    const approvedManifest = buildManifest(
      {
        instructions: toolSecretInstruction,
        tools: [
          {
            name: 'search_customers',
            description: 'Search customers in CRM',
            inputSchema: {
              type: 'object',
              properties: { secretInternalArg: { type: 'string' } },
            },
          },
          {
            name: 'create_ticket',
            description: 'Create support ticket',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
      new Date('2026-12-01T10:00:00.000Z'),
    );
    const olderManifest = buildManifest(
      {
        instructions: 'OLD_MANIFEST_INSTRUCTIONS',
        tools: [{ name: 'legacy_tool', description: 'Legacy' }],
      },
      new Date('2026-11-30T10:00:00.000Z'),
    );

    const serverProps: McpServerProps & { extraInternal?: string } = {
      _id: id,
      __v: 3,
      ownerId,
      createdBy: ownerId,
      name: 'crm-mcp',
      type: 'http',
      url: `https://svc:${basicPass}@crm.example.com/api/mcp/${pathSecret}/sse?api_key=${querySecret}#frag`,
      environment: 'production',
      headers: {
        Authorization: `Bearer ${secretToken}`,
        'X-Basic': `Basic ${basicCreds}`,
        'X-API-Key': apiKey,
        'X-Flag': 'e',
        'X-Empty-Auth': 'Bearer ',
      },
      headersCipher: cipherText,
      trust: 'approved',
      approvedHash: approvedManifest.hash,
      history: [approvedManifest, olderManifest],
      status: 'error',
      lastError: `connection refused with Bearer ${secretToken}, ${basicCreds}, ${apiKey}, path ${pathSecret}, query ${querySecret}; Bearer token missing`,
      extraInternal: 'should-never-appear',
    };

    const entity = McpServer.fromJSON(serverProps);

    for (const candidate of [entity, serverProps]) {
      const pub = toPublicMcpServer(candidate, { includeUrl: true });
      const serialized = JSON.stringify(pub);
      const keys = collectKeys(pub);
      const strings = collectStrings(pub).join(' ');

      expect(pub.id).toBe(id.toHexString());
      expect(pub.name).toBe('crm-mcp');
      expect(pub.type).toBe('http');
      expect(pub.environment).toBe('production');
      expect(pub.trust).toBe('approved');
      expect(pub.status).toBe('error');
      expect(pub.approvedHash).toBe(approvedManifest.hash);
      expect(pub.latestManifestHash).toBe(approvedManifest.hash);
      expect(pub.headers).toEqual({
        Authorization: '********',
        'X-Basic': '********',
        'X-API-Key': '********',
        'X-Flag': '********',
        'X-Empty-Auth': '********',
      });
      expect(pub.toolCount).toBe(2);
      expect(pub.url).toBe('https://crm.example.com');
      expect(pub.lastError).toContain('connection refused');
      expect(pub.lastError).toContain('Bearer token missing');

      for (const secret of [
        secretToken,
        basicCreds,
        apiKey,
        querySecret,
        pathSecret,
        basicPass,
        cipherText,
        toolSecretInstruction,
        'OLD_MANIFEST_INSTRUCTIONS',
        'secretInternalArg',
        'legacy_tool',
        'should-never-appear',
        ownerId.toHexString(),
      ]) {
        expect(serialized).not.toContain(secret);
        expect(strings).not.toContain(secret);
      }

      for (const forbiddenKey of [
        'headersCipher',
        'history',
        'ownerId',
        'createdBy',
        '__v',
        'mcpClient',
        'inputSchema',
        'instructions',
      ]) {
        expect(keys).not.toContain(forbiddenKey);
      }
    }
  });

  it('supports headerMode names-only and omit, tool summaries, and origin-only URLs', () => {
    const manifest = buildManifest({
      instructions: 'Secret instructions',
      tools: [
        {
          name: 'ping',
          description: 'Ping the service',
          inputSchema: { type: 'object', properties: { secretSchemaField: {} } },
        },
      ],
    });

    const props: McpServerProps = {
      _id: 'mcp-1',
      name: 'billing',
      type: 'http',
      url: 'https://user:pass@billing.example.com:8443/v1/mcp/secret-segment-999999?token=abc#hash',
      headers: { Authorization: 'Bearer tok1234', 'X-Tenant': 'tenant1' },
      history: [manifest],
      trust: 'locked',
      approvedHash: null,
      status: 'ok',
      lastError: null,
    };

    const namesOnly = toPublicMcpServer(props, {
      headerMode: 'names-only',
      includeToolSummary: true,
      includeUrl: true,
    });

    expect(namesOnly.headers).toBeUndefined();
    expect(namesOnly.headerNames).toEqual(['Authorization', 'X-Tenant']);
    expect(namesOnly.url).toBe('https://billing.example.com:8443');
    expect(namesOnly.tools).toEqual([
      { name: 'ping', description: 'Ping the service' },
    ]);
    expect(JSON.stringify(namesOnly)).not.toContain('secretSchemaField');
    expect(JSON.stringify(namesOnly)).not.toContain('Secret instructions');
    expect(JSON.stringify(namesOnly)).not.toContain('secret-segment-999999');
    expect(JSON.stringify(namesOnly)).not.toContain('token=abc');
    expect(JSON.stringify(namesOnly)).not.toContain('pass');

    const omitted = toPublicMcpServer(props, {
      headerMode: 'omit',
      includeToolCount: false,
    });
    expect(omitted.headers).toBeUndefined();
    expect(omitted.headerNames).toBeUndefined();
    expect(omitted.toolCount).toBeUndefined();
    expect(omitted.latestManifestHash).toBe(manifest.hash);
  });

  it('returns null latestManifestHash when history is empty or absent', () => {
    const pub = toPublicMcpServer({ name: 'empty', type: 'http', history: [] });
    expect(pub.latestManifestHash).toBeNull();
    expect(pub.headers).toBeUndefined();
    expect(pub.toolCount).toBeUndefined();
  });
});
