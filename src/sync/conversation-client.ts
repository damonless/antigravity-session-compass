export interface ConversationAnnotations {
  title?: string;
  tags?: string[];
  archived?: boolean;
  pinned?: boolean;
  starred?: boolean;
  conversationGroupId?: string;
}

export interface RemoteConversation {
  id: string;
  metadata?: {
    createTime?: string;
    projectId?: string;
    parentConversationId?: string;
    rootConversationId?: string;
    tags?: string[];
  };
  annotations?: ConversationAnnotations;
  state?: {
    summary?: string;
    runState?: string;
    updateTime?: string;
  };
}

export interface ListConversationsOptions {
  pageSize?: number;
  pageToken?: string;
  projectId?: string;
  includeArchived?: boolean;
}

export class ConversationClient {
  private readonly baseUrl: string;
  private readonly csrfToken: string;
  private readonly timeoutMs: number;

  constructor(lsAddress: string, csrfToken: string, timeoutMs = 5000) {
    const cleanAddr = lsAddress.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    if (!cleanAddr) {
      throw new Error('ANTIGRAVITY_LS_ADDRESS is required.');
    }
    if (!csrfToken) {
      throw new Error('ANTIGRAVITY_CSRF_TOKEN is required.');
    }
    this.baseUrl = `http://${cleanAddr}/product.v1.ConversationService`;
    this.csrfToken = csrfToken;
    this.timeoutMs = timeoutMs;
  }

  private async post<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${this.baseUrl}/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': this.csrfToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 200);
      } catch {
        detail = '';
      }
      throw new Error(`ConversationService/${method} failed with HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    }

    return (await res.json()) as T;
  }

  async listConversations(options: ListConversationsOptions = {}): Promise<{
    conversations: RemoteConversation[];
    nextPageToken?: string;
  }> {
    return this.post('ListConversations', {
      pageSize: options.pageSize ?? 50,
      ...(options.pageToken ? { pageToken: options.pageToken } : {}),
      ...(options.projectId ? { projectId: options.projectId } : {}),
      includeArchived: options.includeArchived ?? true,
    });
  }

  async getConversation(conversationId: string): Promise<RemoteConversation> {
    const data = await this.post<RemoteConversation | { conversation?: RemoteConversation }>('GetConversation', {
      conversationId,
    });
    if ('conversation' in data && data.conversation) {
      return data.conversation;
    }
    return data as RemoteConversation;
  }

  async updateConversation(
    conversationId: string,
    annotations: ConversationAnnotations
  ): Promise<RemoteConversation> {
    const data = await this.post<RemoteConversation | { conversation?: RemoteConversation }>('UpdateConversation', {
      conversationId,
      annotations,
    });
    if ('conversation' in data && data.conversation) {
      return data.conversation;
    }
    return data as RemoteConversation;
  }
}
