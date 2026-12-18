export function safeUrl(
    raw: unknown,
    options?: { fallback?: string; allowDataImage?: boolean },
): string {
    const fallback = options?.fallback ?? '#';
    if (typeof raw !== 'string') return fallback;
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    for (let i = 0; i < trimmed.length; i += 1) {
        const code = trimmed.charCodeAt(i);
        if (code < 32 || code === 127) return fallback;
    }
    if (/^\/(?![\\/])/.test(trimmed)) return trimmed;
    if (
        options?.allowDataImage &&
        /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i.test(trimmed)
    ) {
        return trimmed;
    }
    try {
        const parsed = new URL(trimmed);
        return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : fallback;
    } catch {
        return fallback;
    }
}
