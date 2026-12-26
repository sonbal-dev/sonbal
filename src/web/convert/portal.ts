// Files of the Korean open data portal (data.go.kr), whose download button works in two steps.

/** What data.go.kr's download button asks for first: the number of the file, which it then fetches. */
export function portalFile(url: string, data: unknown): string | undefined {
  const u = new URL(url), d = data as { status?: unknown; atchFileId?: unknown; fileDetailSn?: unknown } | null;
  if (u.hostname !== "www.data.go.kr" || u.pathname !== "/tcs/dss/selectFileDataDownload.do" || d?.status !== true || typeof d.atchFileId !== "string") return undefined;
  return `https://www.data.go.kr/cmm/cmm/fileDownload.do?${new URLSearchParams({ atchFileId: d.atchFileId, fileDetailSn: String(d.fileDetailSn ?? 1) })}`;
}
