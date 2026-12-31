import type {
  CreateConversation,
  FreeScoutConversation,
  FreeScoutApiResponse,
  FreeScoutRecipients,
  FreeScoutThread,
  SearchFilters,
} from './types.js';
import { TagPageSchema } from './types.js';

interface RetryOptions {
  maxRetries?: number;
  initialDelay?: number;
  maxDelay?: number;
  timeout?: number;
}

type CreatedThread = Omit<FreeScoutThread, 'id'> & { id?: number };

interface ThreadOptions extends FreeScoutRecipients {
  attachments?: CreateConversation["attachments"];
  imported?: boolean;
  status?: CreateConversation["status"];
}

async function parseCreatedResource<T extends { id?: number }>(response: Response): Promise<T> {
  const text = await response.text();
  let value: unknown = {};
  if (text.trim()) {
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new SyntaxError(
        'FreeScout confirmed creation but returned malformed JSON; do not retry creation solely because of this error.',
        { cause: error }
      );
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(
      'FreeScout confirmed creation but returned an invalid response; do not retry creation solely because of this error.'
    );
  }
  const resource = value as T;
  const header = response.headers.get('Resource-ID');
  const headerId = header && /^\d+$/.test(header) ? Number(header) : undefined;
  const isUsableId = (id: unknown): id is number =>
    typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
  if (isUsableId(resource.id)) return resource;
  if (isUsableId(headerId)) return { ...resource, id: headerId };
  const withoutId = { ...resource };
  delete withoutId.id;
  return withoutId;
}

export class FreeScoutAPI {
  private baseUrl: string;
  private apiKey: string;
  private retryOptions: Required<RetryOptions>;

  constructor(baseUrl: string, apiKey: string, retryOptions?: RetryOptions) {
    this.baseUrl = baseUrl.replace(/\/$/, ''); // Remove trailing slash
    this.apiKey = apiKey;
    this.retryOptions = {
      maxRetries: retryOptions?.maxRetries ?? 3,
      initialDelay: retryOptions?.initialDelay ?? 1000,
      maxDelay: retryOptions?.maxDelay ?? 10000,
      timeout: retryOptions?.timeout ?? 30000,
    };
  }

  /**
   * Parse relative time strings like "7d", "24h", "30m" to ISO date
   */
  private parseRelativeTime(relative: string): string | null {
    const match = relative.match(/^(\d+)([dhm])$/);
    if (!match) return null;

    const value = Number.parseInt(match[1], 10);
    if (!Number.isFinite(value) || value <= 0 || value > 10000) {
      return null;
    }
    const unit = match[2];
    const now = new Date();

    switch (unit) {
      case 'd':
        now.setDate(now.getDate() - value);
        break;
      case 'h':
        now.setHours(now.getHours() - value);
        break;
      case 'm':
        now.setMinutes(now.getMinutes() - value);
        break;
    }

    return now.toISOString();
  }

  /**
   * Exponential backoff retry logic with jitter
   */
  private async sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async retryWithBackoff<T>(fn: () => Promise<T>, retryCount = 0): Promise<T> {
    try {
      return await fn();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const isRetryable =
        message.includes('ECONNRESET') ||
        message.includes('ETIMEDOUT') ||
        message.includes('429') ||
        message.includes('503') ||
        message.includes('502');

      if (!isRetryable || retryCount >= this.retryOptions.maxRetries) {
        throw error;
      }

      // Exponential backoff with jitter
      const delay = Math.min(
        this.retryOptions.initialDelay * Math.pow(2, retryCount) + Math.random() * 1000,
        this.retryOptions.maxDelay
      );

      console.error(
        `[FreeScout API] Retry ${retryCount + 1}/${this.retryOptions.maxRetries} after ${Math.round(delay)}ms. Error: ${message}`
      );

      await this.sleep(delay);
      return this.retryWithBackoff(fn, retryCount + 1);
    }
  }

  /**
   * Convert Markdown formatting to HTML for FreeScout
   */
  private markdownToHtml(text: string): string {
    // Step 1: Extract and protect fenced code blocks FIRST (before any other processing)
    // Use markers that won't be matched by bold/italic patterns and survive HTML escaping
    const fencedCodeBlocks: string[] = [];
    let processed = text.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, _lang, code) => {
      const index = fencedCodeBlocks.length;
      const escapedCode = this.escapeHtml(code.trim());
      fencedCodeBlocks.push(`<pre><code>${escapedCode}</code></pre>`);
      return `[[[FENCED${index}]]]`;
    });

    // Step 2: Extract and protect inline code (before italic/bold conversion)
    const inlineCodeBlocks: string[] = [];
    processed = processed.replace(/`([^`]+)`/g, (_, code) => {
      const index = inlineCodeBlocks.length;
      const escapedCode = this.escapeHtml(code);
      inlineCodeBlocks.push(`<code>${escapedCode}</code>`);
      return `[[[INLINE${index}]]]`;
    });

    // Step 3: Now escape HTML and process formatting on remaining text
    const escaped = this.escapeHtml(processed);

    // Convert bold text: **text** or __text__ -> <strong>text</strong>
    let html = escaped
      .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
      .replace(/__(.*?)__/g, '<strong>$1</strong>');

    // Convert italic text: *text* or _text_ -> <em>text</em> (avoid conflicts with bold)
    html = html.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>');
    html = html.replace(/(?<!_)_([^_]+)_(?!_)/g, '<em>$1</em>');

    // Process the entire text to handle lists that span paragraph breaks
    const lines = html.split('\n');
    const processedLines = [];
    let inOrderedList = false;
    let inUnorderedList = false;
    let currentParagraph = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmedLine = line.trim();

      // Check for empty lines (paragraph breaks)
      if (!trimmedLine) {
        // Check if the next non-empty line is also a list item
        const nextListItemIndex = lines.slice(i + 1).findIndex((nextLine) => {
          const nextTrimmed = nextLine.trim();
          return nextTrimmed && (/^\d+\.\s+/.test(nextTrimmed) || /^[-*]\s+/.test(nextTrimmed));
        });

        // If we're in a list and the next item is also a list item, continue the list
        if ((inOrderedList || inUnorderedList) && nextListItemIndex !== -1) {
          continue; // Skip this empty line but keep the list open
        }

        // Close any current lists before starting new paragraph
        if (inOrderedList) {
          processedLines.push('</ol>');
          inOrderedList = false;
        }
        if (inUnorderedList) {
          processedLines.push('</ul>');
          inUnorderedList = false;
        }

        // Process accumulated paragraph
        if (currentParagraph.length > 0) {
          const paragraphContent = currentParagraph.join('<br>');
          processedLines.push(`<p>${paragraphContent}</p>`);
          currentParagraph = [];
        }

        // Skip extra empty lines
        continue;
      }

      // Check for numbered list items
      if (/^\d+\.\s+/.test(trimmedLine)) {
        // Finish any current paragraph
        if (currentParagraph.length > 0) {
          const paragraphContent = currentParagraph.join('<br>');
          processedLines.push(`<p>${paragraphContent}</p>`);
          currentParagraph = [];
        }

        if (!inOrderedList) {
          if (inUnorderedList) {
            processedLines.push('</ul>');
            inUnorderedList = false;
          }
          processedLines.push('<ol>');
          inOrderedList = true;
        }
        const content = trimmedLine.replace(/^\d+\.\s+/, '');
        processedLines.push(`<li>${content}</li>`);
      }
      // Check for bullet list items
      else if (/^[-*]\s+/.test(trimmedLine)) {
        // Finish any current paragraph
        if (currentParagraph.length > 0) {
          const paragraphContent = currentParagraph.join('<br>');
          processedLines.push(`<p>${paragraphContent}</p>`);
          currentParagraph = [];
        }

        if (!inUnorderedList) {
          if (inOrderedList) {
            processedLines.push('</ol>');
            inOrderedList = false;
          }
          processedLines.push('<ul>');
          inUnorderedList = true;
        }
        const content = trimmedLine.replace(/^[-*]\s+/, '');
        processedLines.push(`<li>${content}</li>`);
      }
      // Regular line
      else {
        // Close any lists
        if (inOrderedList) {
          processedLines.push('</ol>');
          inOrderedList = false;
        }
        if (inUnorderedList) {
          processedLines.push('</ul>');
          inUnorderedList = false;
        }

        // Add to current paragraph
        currentParagraph.push(trimmedLine);
      }
    }

    // Close any remaining lists
    if (inOrderedList) processedLines.push('</ol>');
    if (inUnorderedList) processedLines.push('</ul>');

    // Process any remaining paragraph
    if (currentParagraph.length > 0) {
      const paragraphContent = currentParagraph.join('<br>');
      processedLines.push(`<p>${paragraphContent}</p>`);
    }

    let result = processedLines.join('\n\n');

    // Step 4: Restore protected code blocks
    result = result.replace(/\[\[\[FENCED(\d+)]]]/g, (_, idx) => fencedCodeBlocks[parseInt(idx)]);
    result = result.replace(/\[\[\[INLINE(\d+)]]]/g, (_, idx) => inlineCodeBlocks[parseInt(idx)]);

    return result;
  }

  private escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  private looksLikeHtml(text: string): boolean {
    // Heuristic: if it already contains common HTML tags, assume it's already formatted
    return /<\/?(p|br|div|span|strong|em|ul|ol|li|code|pre|blockquote|h[1-6])\b/i.test(text);
  }

  private containsMarkdownSyntax(text: string): boolean {
    return (
      text.includes('\n') ||
      /\*\*.+?\*\*/.test(text) ||
      /__.+?__/.test(text) ||
      /`[^`]+`/.test(text) ||
      /```[\s\S]*?```/.test(text) || // fenced code blocks
      /^\s*#{1,6}\s+.+/m.test(text) ||
      /^\s*[-*]\s+.+/m.test(text) ||
      /^\s*\d+\.\s+.+/m.test(text)
    );
  }

  private formatForFreeScoutEditor(text: string): string {
    if (this.looksLikeHtml(text)) return text;
    if (!this.containsMarkdownSyntax(text)) return this.escapeHtml(text);
    return this.markdownToHtml(text);
  }

  private async request<T>(
    path: string,
    method: string = 'GET',
    body?: unknown,
    parseCreated?: (response: Response) => Promise<T>
  ): Promise<T> {
    const sendRequest = async () => {
      const url = `${this.baseUrl}/api${path}`;

      const headers: Record<string, string> = {
        'X-FreeScout-API-Key': this.apiKey,
      };

      if (body) {
        headers['Content-Type'] = 'application/json';
      }

      // Create abort controller for timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.retryOptions.timeout);

      try {
        const response = await fetch(url, {
          method,
          headers,
          body: body ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
          const errorText = await response.text();

          // Include status code in error for retry logic
          if (response.status === 429) {
            throw new Error(`FreeScout API rate limit (429): ${errorText}`);
          }
          if (response.status >= 500) {
            throw new Error(`FreeScout API server error (${response.status}): ${errorText}`);
          }

          throw new Error(`FreeScout API error: ${response.status} - ${errorText}`);
        }

        if (method === 'GET' && response.status !== 204) {
          return { kind: 'data' as const, data: (await response.json()) as T };
        }
        return { kind: 'response' as const, response };
      } catch (error: unknown) {
        clearTimeout(timeoutId);

        if (error instanceof Error && error.name === 'AbortError') {
          throw new Error(`FreeScout API timeout after ${this.retryOptions.timeout}ms`, {
            cause: error,
          });
        }

        throw error;
      }
    };
    // A failed response can follow a successful POST. Replaying could send duplicate mail.
    const result = method === "POST" ? await sendRequest() : await this.retryWithBackoff(sendRequest);
    if (result.kind === 'data') return result.data;
    // Write response parsing happens outside the retry loop: a successful
    // write must not be repeated because its response is malformed or incomplete.
    const { response } = result;
    if (parseCreated && (response.status === 201 || response.status === 204)) {
      return parseCreated(response);
    }
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }

  async getConversation(
    ticketId: string,
    includeThreads: boolean = true
  ): Promise<FreeScoutConversation> {
    const embed = includeThreads ? '?embed=threads' : '';
    const conversation = await this.request<FreeScoutConversation>(
      `/conversations/${ticketId}${embed}`
    );
    if (includeThreads || !conversation._embedded) return conversation;

    const embedded = { ...conversation._embedded };
    delete embedded.threads;
    return { ...conversation, _embedded: embedded };
  }

  async createConversation(input: CreateConversation & { userId: number }) {
    const { mailboxId, type, subject, customerEmail, userId, status, assignTo, text } = input;
    const draft = input.draft !== false;
    const recipients = {
      to: input.to ?? [customerEmail],
      cc: input.cc,
      bcc: input.bcc,
      attachments: input.attachments,
    };

    // FreeScout documents draft state only on the separate create-thread endpoint.
    // Keep the customer message and files out of the initial internal note.
    const firstThread = draft
      ? { type: "note", user: userId, text: "Conversation created for a draft reply." }
      : { type: "message", user: userId, text: this.formatForFreeScoutEditor(text), ...recipients };
    let conversation: { id?: number };
    try {
      conversation = await this.request<{ id?: number }>(
        "/conversations",
        "POST",
        {
          mailboxId,
          type,
          subject,
          customer: { email: customerEmail },
          status,
          assignTo,
          imported: draft,
          threads: [firstThread],
        },
        parseCreatedResource
      );
    } catch (error) {
      throw new Error(
        `Could not confirm conversation creation. ${draft ? "No draft was added." : "The message may already have been sent."} Check for an existing ticket before retrying.`,
        { cause: error }
      );
    }

    const id = conversation?.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new Error(
        `FreeScout created the conversation without returning a usable ID. ${draft ? "No draft was added." : "The message may already have been sent."} Find the existing ticket before retrying.`
      );
    }
    const ticketId = String(id);
    if (!draft) return { ticketId, draftId: null };

    let reply: CreatedThread;
    try {
      reply = await this.createDraftReply(ticketId, text, userId, {
        ...recipients,
        imported: true,
        status,
      });
    } catch (error) {
      throw new Error(
        `Created ticket #${ticketId} but could not confirm the draft. Check this ticket before retrying the reply. Do not create another conversation.`,
        { cause: error }
      );
    }
    if (reply.state !== undefined && reply.state !== "draft") {
      throw new Error(
        `Created ticket #${ticketId} but FreeScout reported a non-draft reply. Check the ticket before taking further action.`
      );
    }
    return { ticketId, draftId: reply.id ?? null };
  }

  async addThread(
    ticketId: string,
    type: 'note' | 'message' | 'customer',
    text: string,
    userId?: number,
    state?: 'draft' | 'published',
    options?: ThreadOptions
  ): Promise<CreatedThread> {
    const body = {
      type,
      text: this.formatForFreeScoutEditor(text),
      user: userId,
      state,
      to: options?.to,
      cc: options?.cc,
      bcc: options?.bcc,
      attachments: options?.attachments,
      imported: options?.imported,
      status: options?.status,
    };

    return this.request<CreatedThread>(
      `/conversations/${ticketId}/threads`,
      'POST',
      body,
      parseCreatedResource<CreatedThread>
    );
  }

  async createDraftReply(
    ticketId: string,
    text: string,
    userId: number,
    options?: ThreadOptions
  ): Promise<CreatedThread> {
    return this.addThread(ticketId, 'message', text, userId, 'draft', options);
  }

  async updateConversation(
    ticketId: string,
    updates: {
      status?: 'active' | 'pending' | 'closed' | 'spam';
      assignTo?: number;
      byUser?: number;
    }
  ): Promise<void> {
    await this.request<unknown>(`/conversations/${ticketId}`, 'PUT', updates);
  }

  /**
   * Search conversations with explicit filter parameters
   */
  async searchConversations(
    filters: SearchFilters
  ): Promise<FreeScoutApiResponse<FreeScoutConversation>> {
    const params = new URLSearchParams();

    // Subject search. FreeScout's list API has no body-level full-text search;
    // the closest supported filter is `subject`. `textSearch` is kept as an
    // alias, and the previously sent `query` param does not exist in the API
    // (it was silently ignored), so it is dropped here.
    const subject = filters.subject ?? filters.textSearch;
    if (subject) {
      params.append('subject', subject.trim());
    }

    // Customer email filter
    if (filters.customerEmail) {
      params.append('customerEmail', filters.customerEmail.trim());
    }

    if (filters.tag) params.append('tag', filters.tag);

    // Ticket number lookup
    if (filters.number != null) {
      params.append('number', filters.number.toString());
    }

    // Assignee filter. FreeScout's list API uses `assignedTo`, not `assignee`.
    // Unknown query params are ignored, so the MCP `assignee` name must be mapped.
    // Empty assignedTo selects unassigned conversations; omit the param for "any".
    if (filters.assignee !== undefined && filters.assignee !== 'any') {
      if (filters.assignee === 'unassigned') {
        params.append('assignedTo', '');
      } else {
        params.append('assignedTo', filters.assignee.toString());
      }
    }

    // Status filter
    if (filters.status) {
      if (filters.status === 'all') {
        params.append('status', 'active,pending,closed,spam');
      } else {
        params.append('status', filters.status);
      }
    }

    // State filter - default to 'published' when status is set to exclude deleted tickets
    if (filters.state) {
      params.append('state', filters.state);
    } else if (filters.status) {
      // When searching by status but no explicit state, exclude deleted tickets
      params.append('state', 'published');
    }

    // Mailbox filter
    if (filters.mailboxId != null) {
      params.append('mailboxId', filters.mailboxId.toString());
    }

    // Date filters - convert relative times to ISO dates
    if (filters.updatedSince) {
      const isoDate = this.parseRelativeTime(filters.updatedSince) || filters.updatedSince;
      params.append('updatedSince', isoDate);
    }

    if (filters.createdSince) {
      const isoDate = this.parseRelativeTime(filters.createdSince) || filters.createdSince;
      params.append('createdSince', isoDate);
    }

    // Pagination
    if (filters.page) {
      params.append('page', filters.page.toString());
    }

    if (filters.pageSize) {
      // FreeScout's list API uses `pageSize`, not `per_page`. Unknown query
      // params are ignored, so `per_page` was a silent no-op and every request
      // fell back to the server default of 50 results per page.
      params.append('pageSize', filters.pageSize.toString());
    }

    return this.request<FreeScoutApiResponse<FreeScoutConversation>>(
      `/conversations?${params.toString()}`
    );
  }

  async listTags(
    options: { ticketId?: string; page?: number; pageSize?: number } = {}
  ): Promise<unknown> {
    const params = new URLSearchParams();
    if (options.ticketId !== undefined) params.set('conversationId', options.ticketId);
    if (options.page !== undefined) params.set('page', String(options.page));
    if (options.pageSize !== undefined) params.set('pageSize', String(options.pageSize));
    const query = params.toString();
    return this.request<unknown>(`/tags${query ? `?${query}` : ''}`);
  }

  async updateTags(
    ticketId: string,
    action: 'add' | 'remove' | 'replace',
    requested: string[]
  ): Promise<string[]> {
    let tags: string[];
    if (action === 'replace') {
      tags = [...new Set(requested)];
    } else {
      const existing: string[] = [];
      let totalPages: number | undefined;
      let totalElements: number | undefined;
      let page = 1;
      do {
        const result = TagPageSchema.safeParse(
          await this.listTags({ ticketId, page, pageSize: 100 })
        );
        if (!result.success)
          throw new Error('Cannot update tags: FreeScout returned incomplete tag pagination.');
        const data = result.data;
        if (
          data.page.number !== page ||
          (totalPages !== undefined && data.page.totalPages !== totalPages) ||
          (totalElements !== undefined && data.page.totalElements !== totalElements)
        ) {
          throw new Error('Cannot update tags: FreeScout tag pagination changed while reading.');
        }
        totalPages = data.page.totalPages;
        totalElements = data.page.totalElements;
        existing.push(...data._embedded.tags.map((tag) => tag.name));
        page++;
      } while (page <= totalPages);
      if (
        existing.length !== totalElements ||
        (totalPages === 0 && totalElements !== 0) ||
        new Set(existing).size !== existing.length
      ) {
        throw new Error('Cannot update tags: FreeScout returned an incomplete tag list.');
      }
      const selected = new Set(requested);
      tags =
        action === 'add'
          ? [...new Set([...existing, ...requested])]
          : existing.filter((tag) => !selected.has(tag));
    }
    await this.request<unknown>(`/conversations/${ticketId}/tags`, 'PUT', { tags });
    return tags;
  }

  /**
   * @deprecated Use searchConversations with SearchFilters instead
   */
  async searchConversationsLegacy(
    query: string,
    status?: string,
    state?: string,
    mailboxId?: number
  ): Promise<FreeScoutApiResponse<FreeScoutConversation>> {
    const statusValue = status;
    const stateValue = state;

    return this.searchConversations({
      textSearch: query,
      status:
        statusValue && ['active', 'pending', 'closed', 'spam', 'all'].includes(statusValue)
          ? (statusValue as SearchFilters['status'])
          : undefined,
      state:
        stateValue && ['published', 'deleted'].includes(stateValue)
          ? (stateValue as SearchFilters['state'])
          : undefined,
      mailboxId,
    });
  }

  async listConversations(
    status?: string,
    state?: string,
    assignee?: string | null
  ): Promise<FreeScoutApiResponse<FreeScoutConversation>> {
    const params = new URLSearchParams();
    if (status) params.append('status', status);
    if (state) params.append('state', state);
    if (assignee !== undefined) {
      if (assignee === null) {
        params.append('assignedTo', '');
      } else {
        params.append('assignedTo', assignee);
      }
    }

    return this.request<FreeScoutApiResponse<FreeScoutConversation>>(
      `/conversations?${params.toString()}`
    );
  }

  async getMailboxes(): Promise<unknown> {
    return this.request<unknown>('/mailboxes');
  }

  extractTicketIdFromUrl(url: string): string | null {
    // Match patterns like:
    // https://domain.com/conversation/12345
    // https://domain.com/conversations/12345
    const match = url.match(/conversations?\/(\d+)/);
    return match ? match[1] : null;
  }

  parseTicketInput(input: string): string {
    // Check if input is a URL
    if (input.includes('http')) {
      const ticketId = this.extractTicketIdFromUrl(input);
      if (ticketId) return ticketId;
    }

    // Check if input is numeric (ticket ID)
    if (/^\d+$/.test(input.trim())) {
      return input.trim();
    }

    // Try to extract ticket ID from text like "ticket #12345"
    const match = input.match(/#?(\d+)/);
    if (match) {
      return match[1];
    }

    throw new Error(`Could not extract ticket ID from input: ${input}`);
  }
}
