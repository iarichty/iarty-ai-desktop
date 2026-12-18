/**
 * API clients for the two IARTY backends.
 *
 * - accountApi  → account/auth service   (login handoff, permissions)
 * - aiApi       → AI feature service      (chat, models, credits)
 *
 * Both base URLs come from configuration (see `config.ts` / `.env`); the
 * published source hardcodes none of them.
 *
 * All authenticated calls send `Authorization: Bearer <accessToken>`. Requests
 * never carry an Origin header (Electron main fetch), so the backend's CSRF
 * middleware treats them as Bearer clients and lets them through.
 */
import { ACCOUNT_API_URL, AI_API_URL } from './config';
import { getCookieHeader, readSetCookies, storeSetCookie, clearCookies, setCookieHeader } from './http';
import type {
    ApiEnvelope,
    AiPlan,
    CloudModel,
    TtsCatalog,
    TtsClipResult,
    TtsSynthesizeRequest,
} from '@shared/types';

export class ApiError extends Error {
    status: number;
    code?: string;
    constructor(message: string, status: number, code?: string) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.code = code;
    }
}

interface RequestOptions {
    method?: string;
    body?: unknown;
    token?: string;
    /** User-supplied Gemini key, forwarded as `x-api-key`. */
    apiKey?: string;
    formData?: FormData;
    signal?: AbortSignal;
}

async function request<T>(base: string, path: string, opts: RequestOptions): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    let body: string | FormData | undefined;

    if (opts.formData) {
        body = opts.formData;
    } else if (opts.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(opts.body);
    }

    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    // Sent as a header (never in the JSON body) so it stays out of logs.
    if (opts.apiKey) headers['x-api-key'] = opts.apiKey;
    const cookie = getCookieHeader();
    if (cookie) headers.Cookie = cookie;

    const res = await fetch(`${base}${path}`, {
        method: opts.method ?? 'GET',
        headers,
        body,
        signal: opts.signal ?? AbortSignal.timeout(30_000),
    });

    storeSetCookie(readSetCookies(res));

    const text = await res.text();
    let json: ApiEnvelope<T> | { message?: string } | null = null;
    if (text) {
        try {
            json = JSON.parse(text) as ApiEnvelope<T> | { message?: string };
        } catch {
            if (!res.ok) throw new ApiError(`Request failed (${res.status})`, res.status);
            throw new ApiError('Invalid JSON response from server', 502);
        }
    }

    if (!res.ok) {
        const message =
            (json as { message?: string })?.message || `Request failed (${res.status})`;
        const code = (json as { code?: string })?.code;
        throw new ApiError(message, res.status, code);
    }

    const envelope = json as ApiEnvelope<T>;
    return (envelope?.data ?? (envelope as unknown as T)) as T;
}

// ── Account backend ─────────────────────────────────────────────────────────

interface TokenPayload {
    accessToken: string;
}

export const accountApi = {
    /** Exchanges the refresh cookie for a fresh access token. */
    async refreshToken(): Promise<string> {
        const data = await request<TokenPayload>(ACCOUNT_API_URL, '/token', { method: 'GET' });
        return data.accessToken;
    },

    /** Fetches the permission names for the currently authenticated user. */
    async getPermissions(token: string): Promise<string[]> {
        const data = await request<{ permissions: { name: string }[] }>(
            ACCOUNT_API_URL,
            '/get-auth-permissions',
            { token },
        );
        return (data.permissions ?? []).map((p) => p.name);
    },

    async checkAuth(): Promise<boolean> {
        try {
            const data = await request<{ auth: boolean }>(ACCOUNT_API_URL, '/checkauth', {
                method: 'GET',
            });
            return Boolean(data.auth);
        } catch {
            return false;
        }
    },

    async logout(token: string): Promise<void> {
        try {
            await request(ACCOUNT_API_URL, '/signout', { method: 'DELETE', token });
        } finally {
            clearCookies();
        }
    },

    /** Seeds the in-process cookie jar from a previously persisted cookie. */
    seedCookie(cookie: string): void {
        setCookieHeader(cookie);
    },
};

// ── AI backend ──────────────────────────────────────────────────────────────

export const aiApi = {
    async getModels(token: string): Promise<CloudModel[]> {
        const data = await request<{ models: CloudModel[] }>(AI_API_URL, '/ai/models', { token });
        return data.models ?? [];
    },

    async getMyPlan(token: string): Promise<AiPlan> {
        return request<AiPlan>(AI_API_URL, '/me/ai-plans', { token });
    },

    /**
     * Opens a streaming SSE chat request. Returns the raw Response so the
     * caller can read the body incrementally. A 403 means out-of-credits.
     */
    async openChatStream(
        token: string,
        form: FormData,
        signal: AbortSignal,
    ): Promise<Response> {
        return this.openStream(token, '/ai/chat', form, signal);
    },

    /**
     * Opens a streaming SSE request against any AI feature path (PRD builder,
     * minutes, study, roasts). Returns the raw Response for incremental reads.
     */
    async openStream(
        token: string,
        path: string,
        form: FormData,
        signal: AbortSignal,
    ): Promise<Response> {
        const res = await fetch(`${AI_API_URL}${path}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
            body: form,
            signal,
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            let message = `Request failed (${res.status})`;
            try {
                const parsed = JSON.parse(text) as { message?: string };
                if (parsed.message) message = parsed.message;
            } catch {
                /* non-JSON error body */
            }
            // 404 = the deployed backend is older than this client and does not
            // expose this route yet; surface a clearer, actionable message.
            if (res.status === 404) {
                message = 'This feature is unavailable — the backend needs to be updated.';
            }
            throw new ApiError(message, res.status);
        }
        return res;
    },

    /** Non-streaming JSON call (study quiz) returning the parsed `data` payload. */
    async studyQuiz(
        token: string,
        form: FormData,
        signal: AbortSignal,
    ): Promise<unknown> {
        const res = await fetch(`${AI_API_URL}/ai/study-quiz`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
            body: form,
            signal,
        });
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            let message = `Request failed (${res.status})`;
            try {
                const parsed = JSON.parse(text) as { message?: string };
                if (parsed.message) message = parsed.message;
            } catch {
                /* ignore */
            }
            throw new ApiError(message, res.status);
        }
        // The quiz endpoint streams SSE chunks (section: 'quiz').
        const raw = await res.text();
        let content = '';
        for (const line of raw.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') continue;
            try {
                const parsed = JSON.parse(data) as { content?: string; error?: string };
                if (parsed.error) throw new ApiError(parsed.error, 502);
                if (parsed.content) content += parsed.content;
            } catch (err) {
                if (err instanceof ApiError) throw err;
            }
        }
        return content;
    },
};

// ── Text-to-Speech ─────────────────────────────────────────────────────────

/**
 * Text-to-speech endpoints.
 *
 * `synthesize` asks for the JSON envelope (`Accept: application/json`) rather
 * than raw bytes so the renderer also receives the clip's duration and credit
 * cost. The base64 WAV is handed to the renderer, which owns the player and the
 * client-side export.
 */
export const ttsApi = {
    /** Public catalog — works signed-out, but the token is sent when present. */
    async getCatalog(token?: string): Promise<TtsCatalog> {
        return request<TtsCatalog>(AI_API_URL, '/tts/catalog', { token });
    },

    /**
     * Generates speech. A 403 means out-of-credits or an expired plan, which
     * the renderer maps onto an upgrade prompt.
     *
     * `apiKey` is the user's own Gemini key. The 3.8 models are BYO-key, so
     * without it the backend rejects the request; legacy models ignore it.
     */
    async synthesize(
        token: string,
        body: TtsSynthesizeRequest,
        apiKey?: string,
    ): Promise<TtsClipResult> {
        return request<TtsClipResult>(AI_API_URL, '/tts/synthesize', {
            method: 'POST',
            token,
            body,
            apiKey,
        });
    },
};
