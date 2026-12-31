import { FreeScoutAPI } from '../freescout-api.js';
import { CreateConversationSchema, ConversationSchema, ThreadSchema, CustomerSchema } from '../types.js';
import { vi } from 'vitest';

// Mock fetch globally
const mockFetch = vi.fn();
const globalWithFetch = globalThis as typeof globalThis & {
  fetch: typeof mockFetch;
};
globalWithFetch.fetch = mockFetch;

describe('FreeScoutAPI', () => {
  let api: FreeScoutAPI;
  const mockBaseUrl = 'https://test.freescout.com';
  const mockApiKey = 'test-key-123';

  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    api = new FreeScoutAPI(mockBaseUrl, mockApiKey, {
      maxRetries: 2,
      initialDelay: 0,
      maxDelay: 0,
      timeout: 250,
    });
    mockFetch.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('constructor', () => {
    it('should initialize with correct base URL and headers', () => {
      expect(api).toBeInstanceOf(FreeScoutAPI);
    });

    it('should remove trailing slash from base URL', () => {
      const apiWithSlash = new FreeScoutAPI('https://test.com/', mockApiKey);
      expect(apiWithSlash).toBeInstanceOf(FreeScoutAPI);
    });
  });

  describe('getConversation', () => {
    const mockConversationResponse = {
      id: 123,
      number: 456,
      subject: 'Test Issue',
      status: 'active',
      state: 'published',
      user_id: 1,
      customer_id: 10,
      mailbox_id: 5,
      created_at: '2024-01-01T00:00:00Z',
      updated_at: '2024-01-01T00:00:00Z',
      _embedded: {
        threads: [],
        customer: { id: 10, email: 'customer@example.com' },
      },
    };

    it('should fetch and validate a conversation successfully', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockConversationResponse,
      });

      const result = await api.getConversation('123');

      expect(mockFetch).toHaveBeenCalledWith(
        `${mockBaseUrl}/api/conversations/123?embed=threads`,
        expect.objectContaining({
          headers: expect.objectContaining({
            'X-FreeScout-API-Key': mockApiKey,
          }),
        })
      );

      // Validate against schema
      const parsed = ConversationSchema.parse(result);
      expect(parsed.id).toBe(123);
      expect(parsed.subject).toBe('Test Issue');
    });

    it('omits threads from the returned detail when FreeScout embeds them by default', async () => {
      const response = {
        ...mockConversationResponse,
        _embedded: {
          ...mockConversationResponse._embedded,
          threads: [{ id: 9, type: 'customer', body: 'Private message' }],
        },
      };
      mockFetch.mockResolvedValue({ ok: true, status: 200, json: async () => response });

      const withoutThreads = await api.getConversation('123', false);
      expect(mockFetch.mock.calls[0][0]).toBe(`${mockBaseUrl}/api/conversations/123`);
      expect(withoutThreads._embedded).not.toHaveProperty('threads');
      expect(withoutThreads._embedded?.customer).toEqual(response._embedded.customer);
      expect(withoutThreads.subject).toBe(response.subject);
      expect(response._embedded.threads).toHaveLength(1);

      const withThreads = await api.getConversation('123', true);
      expect(withThreads._embedded?.threads).toEqual(response._embedded.threads);
    });

    it('should retry on transient failures', async () => {
      mockFetch.mockRejectedValueOnce(new Error('ECONNRESET')).mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockConversationResponse,
      });

      const result = await api.getConversation('123');
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(result.id).toBe(123);
    });

    it('retries a transient failure while reading a GET response body', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => {
            throw new Error('ECONNRESET');
          },
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => mockConversationResponse,
        });
      await expect(api.getConversation('123')).resolves.toMatchObject({ id: 123 });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('should handle 404 errors gracefully', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: async () => 'Conversation not found',
      });

      await expect(api.getConversation('999')).rejects.toThrow(/404/);
    });

    it('should handle rate limiting with exponential backoff', async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          text: async () => 'Rate limited',
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => mockConversationResponse,
        });

      const result = await api.getConversation('123');
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(result.id).toBe(123);
    });

    it('should timeout after max retries', async () => {
      mockFetch.mockRejectedValue(new Error('ETIMEDOUT'));

      await expect(api.getConversation('123')).rejects.toThrow();
      expect(mockFetch.mock.calls.length).toBeGreaterThan(1);
    }, 15000);
  });

  describe('searchConversations', () => {
    const mockSearchResponse = {
      _embedded: {
        conversations: [
          {
            id: 1,
            number: 100,
            subject: 'Test 1',
            status: 'active',
            state: 'published',
            user_id: 1,
            customer_id: 10,
            mailbox_id: 5,
            created_at: '2024-01-01T00:00:00Z',
            updated_at: '2024-01-01T00:00:00Z',
          },
          {
            id: 2,
            number: 101,
            subject: 'Test 2',
            status: 'pending',
            state: 'published',
            user_id: null,
            customer_id: 11,
            mailbox_id: 5,
            created_at: '2024-01-01T00:00:00Z',
            updated_at: '2024-01-01T00:00:00Z',
          },
        ],
      },
      page: { size: 50, totalElements: 2, totalPages: 1, number: 1 },
    };

    it('should search with explicit filters', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockSearchResponse,
      });

      const result = await api.searchConversations({
        textSearch: 'authentication',
        status: 'active',
        assignee: 'unassigned',
      });

      expect(result._embedded?.conversations).toHaveLength(2);

      const url = new URL(mockFetch.mock.calls[0][0] as string);
      // textSearch is an alias for the subject filter; the old `query` param
      // does not exist in the FreeScout API.
      expect(url.searchParams.get('subject')).toBe('authentication');
      expect(url.searchParams.has('query')).toBe(false);
      expect(url.searchParams.get('status')).toBe('active');
      // FreeScout documents empty assignedTo as the unassigned filter.
      expect(url.searchParams.has('assignedTo')).toBe(true);
      expect(url.searchParams.get('assignedTo')).toBe('');
      expect(url.searchParams.has('assignee')).toBe(false);
    });

    it('should map a numeric assignee to assignedTo', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockSearchResponse,
      });

      await api.searchConversations({
        assignee: 7,
        mailboxId: 6,
        status: 'active',
        page: 1,
        pageSize: 50,
      });

      const url = new URL(mockFetch.mock.calls[0][0] as string);
      expect(url.searchParams.get('assignedTo')).toBe('7');
      expect(url.searchParams.get('mailboxId')).toBe('6');
      expect(url.searchParams.get('status')).toBe('active');
      expect(url.searchParams.get('page')).toBe('1');
      expect(url.searchParams.get('pageSize')).toBe('50');
      expect(url.searchParams.has('assignee')).toBe(false);
    });

    it('should map subject, customerEmail and number to FreeScout filters', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockSearchResponse,
      });

      await api.searchConversations({
        subject: 'invoice',
        customerEmail: 'jane@example.com',
        number: 3704,
      });

      const url = new URL(mockFetch.mock.calls[0][0] as string);
      expect(url.searchParams.get('subject')).toBe('invoice');
      expect(url.searchParams.get('customerEmail')).toBe('jane@example.com');
      expect(url.searchParams.get('number')).toBe('3704');
    });

    it('should omit assignment filter when assignee is any', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockSearchResponse,
      });

      await api.searchConversations({
        assignee: 'any',
        status: 'active',
        mailboxId: 6,
      });

      const url = new URL(mockFetch.mock.calls[0][0] as string);
      expect(url.searchParams.has('assignedTo')).toBe(false);
      expect(url.searchParams.has('assignee')).toBe(false);
      expect(url.searchParams.get('status')).toBe('active');
      expect(url.searchParams.get('mailboxId')).toBe('6');
    });

    it('should prefer explicit subject over the textSearch alias', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockSearchResponse,
      });

      await api.searchConversations({ subject: 'billing', textSearch: 'ignored' });

      const url = new URL(mockFetch.mock.calls[0][0] as string);
      expect(url.searchParams.get('subject')).toBe('billing');
    });

    it('should omit assignment filter when assignee is not provided', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockSearchResponse,
      });

      await api.searchConversations({
        status: 'active',
        textSearch: 'error',
      });

      const url = new URL(mockFetch.mock.calls[0][0] as string);
      expect(url.searchParams.has('assignedTo')).toBe(false);
      expect(url.searchParams.has('assignee')).toBe(false);
      expect(url.searchParams.get('subject')).toBe('error');
    });

    it('should handle empty search results', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          _embedded: { conversations: [] },
          page: { size: 50, totalElements: 0, totalPages: 0, number: 1 },
        }),
      });

      const result = await api.searchConversations({
        textSearch: 'nonexistent',
      });
      expect(result._embedded?.conversations).toHaveLength(0);
    });

    it('should use comma-separated values for status all', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockSearchResponse,
      });

      await api.searchConversations({ status: 'all' });

      const url = mockFetch.mock.calls[0][0] as string;
      expect(url).toContain('status=active%2Cpending%2Cclosed%2Cspam');
    });

    it('should default state to published when status is set', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockSearchResponse,
      });

      await api.searchConversations({ status: 'active' });

      const url = new URL(mockFetch.mock.calls[0][0] as string);
      expect(url.searchParams.get('status')).toBe('active');
      expect(url.searchParams.get('state')).toBe('published');
    });

    it('should not override explicit state filter', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockSearchResponse,
      });

      await api.searchConversations({ status: 'active', state: 'deleted' });

      const url = new URL(mockFetch.mock.calls[0][0] as string);
      expect(url.searchParams.get('status')).toBe('active');
      expect(url.searchParams.get('state')).toBe('deleted');
    });

    it('should not add state when no status filter is set', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockSearchResponse,
      });

      await api.searchConversations({ textSearch: 'test' });

      const url = new URL(mockFetch.mock.calls[0][0] as string);
      expect(url.searchParams.get('state')).toBeNull();
    });

    it('should respect pagination parameters', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockSearchResponse,
      });

      await api.searchConversations({ textSearch: 'test', page: 2 });

      const url = mockFetch.mock.calls[0][0] as string;
      expect(url).toContain('page=2');
    });

    it('should send pageSize using the FreeScout param name', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockSearchResponse,
      });

      await api.searchConversations({ pageSize: 5 });

      const url = new URL(mockFetch.mock.calls[0][0] as string);
      // FreeScout expects `pageSize`; the previous `per_page` was ignored.
      expect(url.searchParams.get('pageSize')).toBe('5');
      expect(url.searchParams.has('per_page')).toBe(false);
    });
  });

  describe('updateConversation', () => {
    it('should update conversation status', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({}),
      });

      await api.updateConversation('123', { status: 'closed' });

      expect(mockFetch).toHaveBeenCalledWith(
        `${mockBaseUrl}/api/conversations/123`,
        expect.objectContaining({
          method: 'PUT',
          body: expect.stringContaining('"status":"closed"'),
        })
      );
    });

    it('sends the initiating user ID with ticket updates', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({}),
      });

      await api.updateConversation('123', { assignTo: 22, byUser: 9 });

      const body = JSON.parse((mockFetch.mock.calls[0][1]?.body as string) || '{}');
      expect(body).toMatchObject({ assignTo: 22, byUser: 9 });
    });

    it('accepts a successful 204 update without trying to parse a response body', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 204,
      });

      await expect(api.updateConversation('123', { status: 'closed' })).resolves.toBeUndefined();
    });

    it('should handle update failures', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: async () => 'Invalid status',
      });

      await expect(api.updateConversation('123', { status: 'closed' })).rejects.toThrow();
    });
  });

  describe("createConversation", () => {
    const input = {
      ...CreateConversationSchema.parse({
        mailboxId: 2,
        subject: "Welcome",
        customerEmail: "client@example.org",
        text: "**Hello**",
        cc: ["team@example.org"],
        bcc: ["audit@example.org"],
        attachments: [{ fileName: "hello.txt", mimeType: "text/plain", data: "SGk=" }],
        status: "active",
        assignTo: 4,
      }),
      userId: 7,
    };

    it("defaults to an imported note followed by an unsent draft with the files", async () => {
      mockFetch
        .mockResolvedValueOnce(new Response(null, { status: 201, headers: { "Resource-ID": "12" } }))
        .mockResolvedValueOnce(new Response(null, { status: 201, headers: { "Resource-ID": "15" } }));

      await expect(api.createConversation(input)).resolves.toEqual({ ticketId: "12", draftId: 15 });
      expect(mockFetch).toHaveBeenCalledTimes(2);
      const [[url, create], [threadUrl, reply]] = mockFetch.mock.calls;
      expect(url).toBe(`${mockBaseUrl}/api/conversations`);
      expect(create.method).toBe("POST");
      expect(JSON.parse(create.body)).toEqual({
        type: "email",
        mailboxId: 2,
        subject: "Welcome",
        customer: { email: input.customerEmail },
        status: "active",
        assignTo: 4,
        imported: true,
        threads: [{ type: "note", user: 7, text: "Conversation created for a draft reply." }],
      });
      expect(threadUrl).toBe(`${url}/12/threads`);
      expect(reply.method).toBe("POST");
      expect(JSON.parse(reply.body)).toEqual({
        type: "message",
        user: 7,
        text: expect.stringContaining("<strong>Hello</strong>"),
        state: "draft",
        imported: true,
        status: "active",
        to: [input.customerEmail],
        cc: input.cc,
        bcc: input.bcc,
        attachments: input.attachments,
      });
    });

    it("publishes in one request only when explicitly requested", async () => {
      mockFetch.mockResolvedValueOnce(Response.json({ id: 12 }, { status: 201 }));
      const to = ["contact@example.org"];
      await api.createConversation({ ...input, to, draft: false });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toMatchObject({
        imported: false,
        threads: [{ type: "message", user: 7, to, attachments: input.attachments }],
      });
    });

    it("warns about possible delivery without retrying an ambiguous publish", async () => {
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await expect(api.createConversation({ ...input, draft: false })).rejects.toThrow(
        "may already have been sent"
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("does not claim a draft when FreeScout reports a published thread", async () => {
      mockFetch
        .mockResolvedValueOnce(Response.json({ id: 12 }, { status: 201 }))
        .mockResolvedValueOnce(Response.json({ id: 15, state: "published" }, { status: 201 }));
      await expect(api.createConversation(input)).rejects.toThrow(/ticket #12.*non-draft/);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("stops if the new ticket has no usable ID", async () => {
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 201 }));
      await expect(api.createConversation(input)).rejects.toThrow("No draft was added");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("reports the existing ticket and never replays an ambiguous draft write", async () => {
      mockFetch
        .mockResolvedValueOnce(Response.json({ id: 12 }, { status: 201 }))
        .mockResolvedValueOnce(new Response(null, { status: 503 }));
      await expect(api.createConversation(input)).rejects.toThrow("Created ticket #12");
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('addThread', () => {
    it('accepts an empty 201 and uses a valid Resource-ID without retrying', async () => {
      mockFetch.mockResolvedValue(
        new Response(null, { status: 201, headers: { 'Resource-ID': '25' } })
      );
      await expect(api.createDraftReply('123', 'hello', 1)).resolves.toMatchObject({ id: 25 });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('preserves JSON bodies and accepts creation when the ID is unavailable', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 42, body: 'created' }), { status: 201 })
      );
      mockFetch.mockResolvedValueOnce(
        new Response(null, { status: 201, headers: { 'Resource-ID': 'invalid' } })
      );
      await expect(api.createDraftReply('123', 'hello', 1)).resolves.toMatchObject({
        id: 42,
        body: 'created',
      });
      await expect(api.createDraftReply('123', 'hello', 1)).resolves.toEqual({});
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('does not retry a malformed nonempty successful creation response', async () => {
      mockFetch.mockResolvedValue(new Response('{"id":503', { status: 201 }));
      await expect(api.createDraftReply('123', 'hello', 1)).rejects.toThrow(SyntaxError);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
    it('should add a thread to a conversation', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          id: 456,
          type: 'note',
          body: 'Test note',
          created_by_customer: false,
          created_at: '2024-01-01T00:00:00Z',
        }),
      });

      await api.addThread('123', 'note', 'Test note', 1);

      expect(mockFetch).toHaveBeenCalledWith(
        `${mockBaseUrl}/api/conversations/123/threads`,
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"text":"Test note"'),
        })
      );
    });

    it('should include recipient fields when provided', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          id: 459,
          type: 'message',
          body: 'Test reply',
          created_by_customer: false,
          created_at: '2024-01-01T00:00:00Z',
        }),
      });

      await api.createDraftReply('123', 'Test reply', 1, {
        to: ['customer@example.com'],
        cc: ['team@example.com'],
        bcc: ['audit@example.com'],
      });

      const callBody = JSON.parse((mockFetch.mock.calls[0][1]?.body as string) || '{}');
      expect(callBody.to).toEqual(['customer@example.com']);
      expect(callBody.cc).toEqual(['team@example.com']);
      expect(callBody.bcc).toEqual(['audit@example.com']);
      expect(callBody.state).toBe('draft');
    });

    it('should convert markdown to HTML for notes', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          id: 457,
          type: 'note',
          body: '<strong>bold</strong>',
          created_by_customer: false,
          created_at: '2024-01-01T00:00:00Z',
        }),
      });

      await api.addThread('123', 'note', '**bold**\n\n- item', 1);

      const callBody = mockFetch.mock.calls[0][1]?.body as string;
      expect(callBody).toContain('<strong>bold</strong>');
      expect(callBody).toContain('<ul>');
      expect(callBody).toContain('<li>item</li>');
    });

    it('should preserve raw HTML in notes', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          id: 458,
          type: 'note',
          body: '<p>Hello</p>',
          created_by_customer: false,
          created_at: '2024-01-01T00:00:00Z',
        }),
      });

      await api.addThread('123', 'note', '<p>Hello</p>', 1);

      const callBody = mockFetch.mock.calls[0][1]?.body as string;
      expect(callBody).toContain('<p>Hello</p>');
    });
  });

  describe('Schema Validation', () => {
    it('should validate conversation schema with all required fields', () => {
      const validConversation = {
        id: 1,
        number: 100,
        subject: 'Test',
        status: 'active',
        state: 'published',
        user_id: 1,
        customer_id: 10,
        mailbox_id: 5,
        created_at: '2024-01-01T00:00:00Z',
        updated_at: '2024-01-01T00:00:00Z',
      };

      expect(() => ConversationSchema.parse(validConversation)).not.toThrow();
    });

    it('should reject invalid conversation data', () => {
      const invalidConversation = {
        id: 'not-a-number',
        number: 100,
        status: 'invalid-status',
      };

      expect(() => ConversationSchema.parse(invalidConversation)).toThrow();
    });

    it('should validate thread schema', () => {
      const validThread = {
        id: 1,
        type: 'message',
        body: 'Thread body',
        created_by_customer: false,
        created_at: '2024-01-01T00:00:00Z',
      };

      expect(() => ThreadSchema.parse(validThread)).not.toThrow();
    });

    it('should validate customer schema', () => {
      const validCustomer = {
        id: 10,
        email: 'customer@example.com',
        first_name: 'John',
        last_name: 'Doe',
      };

      expect(() => CustomerSchema.parse(validCustomer)).not.toThrow();
    });
  });

  describe('URL Parsing', () => {
    it('should extract ticket ID from FreeScout URL', () => {
      const url = 'https://test.freescout.com/conversation/123';
      const result = api.extractTicketIdFromUrl(url);
      expect(result).toBe('123');
    });

    it('should return null for invalid URLs', () => {
      const result = api.extractTicketIdFromUrl('not-a-url');
      expect(result).toBeNull();
    });

    it('should parse various ticket input formats', () => {
      expect(api.parseTicketInput('123')).toBe('123');
      expect(api.parseTicketInput('https://test.com/conversation/456')).toBe('456');
    });
  });

  describe('Error Recovery', () => {
    it('should handle malformed JSON responses', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('Invalid JSON');
        },
      });

      await expect(api.getConversation('123')).rejects.toThrow();
    });

    it('should abort requests that exceed timeout', async () => {
      api = new FreeScoutAPI(mockBaseUrl, mockApiKey, {
        maxRetries: 0,
        initialDelay: 0,
        maxDelay: 0,
        timeout: 10,
      });

      mockFetch.mockImplementationOnce((_url: string, init?: RequestInit) => {
        return new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      });

      await expect(api.getConversation('123')).rejects.toThrow(/timeout after 10ms/);
    });
  });

  describe('Markdown to HTML Conversion', () => {
    const mockThreadResponse = {
      id: 1,
      type: 'note',
      body: '',
      created_by_customer: false,
      created_at: '2024-01-01T00:00:00Z',
    };

    it('should handle basic markdown formatting', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockThreadResponse,
      });

      await api.createDraftReply('123', '**bold**', 1, {
        cc: ['team@example.com'],
      });

      const callBody = JSON.parse((mockFetch.mock.calls[0][1]?.body as string) || '{}');
      expect(callBody.text).toContain('<strong>bold</strong>');
      expect(callBody.cc).toEqual(['team@example.com']);
    });

    it('should preserve underscores in inline code', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockThreadResponse,
      });

      await api.addThread('123', 'note', 'Use `wpf_ecommerce_hubspot_deal_properties` filter', 1);

      const callBody = mockFetch.mock.calls[0][1]?.body as string;
      expect(callBody).toContain('<code>wpf_ecommerce_hubspot_deal_properties</code>');
      expect(callBody).not.toContain('<em>ecommerce</em>');
    });

    it('should handle fenced code blocks with language', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockThreadResponse,
      });

      const markdown = '```php\nadd_filter("hook", function($val) {\n  return $val;\n});\n```';
      await api.addThread('123', 'note', markdown, 1);

      const callBody = mockFetch.mock.calls[0][1]?.body as string;
      expect(callBody).toContain('<pre><code>');
      expect(callBody).toContain('add_filter');
      expect(callBody).not.toContain('<em>');
    });

    it('should not italicize underscores in fenced code blocks', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockThreadResponse,
      });

      const markdown = '```\n$my_var = get_user_meta($user_id);\n```';
      await api.addThread('123', 'note', markdown, 1);

      const callBody = mockFetch.mock.calls[0][1]?.body as string;
      expect(callBody).toContain('my_var');
      expect(callBody).toContain('get_user_meta');
      expect(callBody).toContain('user_id');
      expect(callBody).not.toContain('<em>');
    });

    it('should handle mixed inline code and text with underscores', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => mockThreadResponse,
      });

      const markdown = 'Use `some_function` and _italicized text_ here';
      await api.addThread('123', 'note', markdown, 1);

      const callBody = mockFetch.mock.calls[0][1]?.body as string;
      expect(callBody).toContain('<code>some_function</code>');
      expect(callBody).toContain('<em>italicized text</em>');
    });
  });
});
