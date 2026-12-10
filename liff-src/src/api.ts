const rawBase = (import.meta.env.VITE_API_BASE as string | undefined) || '';
export const API_BASE = rawBase.trim().replace(/\/+$/, '');

export function apiUrl(path: string): string {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return API_BASE ? `${API_BASE}${cleanPath}` : cleanPath;
}