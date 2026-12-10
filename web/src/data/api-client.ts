import type { ErrorJson, LoopJournalPageJson, LoopJson } from '@backe/ui/api.ts';

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Fehler der API in der Form des Fehler-JSON; `status` 0 heißt: keine Antwort bekommen. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly hint?: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, hint?: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    if (hint !== undefined) this.hint = hint;
    if (details !== undefined) this.details = details;
  }
}

/**
 * Jeder Wurf als `ApiError`: Server-Fehler bleiben, wie sie sind, alles andere wird `unexpected`.
 * Nicht `offline`: Einen ausgebliebenen Server meldet `request` selbst; was sonst wirft (etwa
 * `res.json()` auf einer Antwort ohne JSON), kam womöglich an.
 */
export function asApiError(cause: unknown): ApiError {
  return cause instanceof ApiError
    ? cause
    : new ApiError(0, 'unexpected', cause instanceof Error ? cause.message : String(cause));
}

function isErrorJson(v: unknown): v is ErrorJson {
  if (typeof v !== 'object' || v === null || !('error' in v)) return false;
  const e = (v as { error: unknown }).error;
  return (
    typeof e === 'object' &&
    e !== null &&
    typeof (e as { code?: unknown }).code === 'string' &&
    typeof (e as { message?: unknown }).message === 'string'
  );
}

// Lazy: jsdom kennt kein `fetch` zum Zeitpunkt des Imports garantiert, Tests reichen ein eigenes herein.
const defaultFetch: Fetch = (input, init) => globalThis.fetch(input, init);

/** Eine Anfrage und ihre Auswertung: keine Antwort heißt offline, nicht `ok` wird zum `ApiError`. */
async function request<T>(path: string, init: RequestInit | undefined, fetchFn: Fetch): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(path, init);
  } catch (cause) {
    throw new ApiError(0, 'offline', cause instanceof Error ? cause.message : 'offline');
  }
  if (res.ok) return (await res.json()) as T;
  const body: unknown = await res.json().catch(() => undefined);
  if (isErrorJson(body)) {
    const { code, message, hint, details } = body.error;
    throw new ApiError(res.status, code, message, hint, details);
  }
  throw new ApiError(res.status, 'http', res.statusText);
}

export function getJson<T>(path: string, fetchFn: Fetch = defaultFetch): Promise<T> {
  return request<T>(path, undefined, fetchFn);
}

export function postJson<T>(
  path: string,
  body: unknown,
  fetchFn: Fetch = defaultFetch,
): Promise<T> {
  return request<T>(
    path,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    fetchFn,
  );
}

export function putBytes<T>(path: string, bytes: Blob, fetchFn: Fetch = defaultFetch): Promise<T> {
  return request<T>(
    path,
    { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes },
    fetchFn,
  );
}

/**
 * `GET /api/b/<b>/loop?shift=<uuid>`: der Loop-Zustand, mit `shift` der einer bestimmten Schicht;
 * 404 `not_found`, wenn das Backlog keinen Loop hat oder die Schicht unbekannt ist.
 */
export function loopState(
  backlog: string,
  fetchFn: Fetch = defaultFetch,
  shift?: string,
): Promise<LoopJson> {
  const qs = shift === undefined ? '' : `?shift=${encodeURIComponent(shift)}`;
  return getJson<LoopJson>(`/api/b/${encodeURIComponent(backlog)}/loop${qs}`, fetchFn);
}

/** `GET /api/b/<b>/loop/journal`: neueste zuerst; `before` = nur Einträge mit kleinerer ID. */
export function loopJournal(
  backlog: string,
  params: { issue?: string; before?: number; limit?: number } = {},
  fetchFn: Fetch = defaultFetch,
): Promise<LoopJournalPageJson> {
  const q = new URLSearchParams();
  if (params.issue !== undefined) q.set('issue', params.issue);
  if (params.before !== undefined) q.set('before', String(params.before));
  if (params.limit !== undefined) q.set('limit', String(params.limit));
  const qs = q.size > 0 ? `?${q}` : '';
  return getJson<LoopJournalPageJson>(
    `/api/b/${encodeURIComponent(backlog)}/loop/journal${qs}`,
    fetchFn,
  );
}
