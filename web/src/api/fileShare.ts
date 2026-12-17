function parseLineNumber(value: string | null): number | undefined {
  const line = Number(value);
  return Number.isSafeInteger(line) && line > 0 ? line : undefined;
}

export function filePreviewLines(params = new URLSearchParams(window.location.search)) {
  return { line: parseLineNumber(params.get('line')), endLine: parseLineNumber(params.get('endLine')) };
}

export function buildFileShareUrl(fileShareToken: string, url = new URL(window.location.href)): URL {
  const params = new URLSearchParams({ view: 'file-preview', fileShareToken });
  const { line, endLine } = filePreviewLines(url.searchParams);
  if (line !== undefined) {
    params.set('line', String(line));
    if (endLine !== undefined) params.set('endLine', String(endLine));
  }
  url.search = params.toString();
  return url;
}

export async function buildConfiguredFileLink(url: URL, signal?: AbortSignal): Promise<string> {
  const { file_link_origin: origin } = await requestPreviewJSON<{ file_link_origin: string }>(
    '/api/v1/config/settings/file-link-origin', { cache: 'no-store', signal },
  );
  if (!origin) return url.href;
  const link = new URL(origin);
  link.pathname = url.pathname;
  link.search = url.search;
  link.hash = url.hash;
  return link.href;
}

export async function requestPreviewJSON<T>(endpoint: string, init?: RequestInit): Promise<T> {
  const request = `${init?.method ?? 'GET'} ${endpoint}`;
  let response: Response;
  try {
    response = await fetch(endpoint, init);
  } catch (reason) {
    throw new Error(`${request}\n${String(reason)}`, { cause: reason });
  }
  const rawBody = await response.text();
  if (!response.ok) {
    const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
    throw new Error(`${request} returned HTTP ${status}${rawBody ? `\n${rawBody}` : ''}`);
  }
  try {
    return JSON.parse(rawBody);
  } catch (reason) {
    throw new Error(`${request} returned invalid JSON\n${rawBody}`, { cause: reason });
  }
}
