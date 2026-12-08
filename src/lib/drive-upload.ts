// Send a file to Admetos Drive with the ticket Operate's server opened:
// fixed-size parts straight to Drive, each sent again once if it fails,
// because a part sent again replaces the first (Admetos ADR 0053).

export type DriveTicket = { uploadId: string; url: string; token: string; partBytes: number; parts: number };

export async function sendParts(file: Blob, ticket: DriveTicket, doFetch: typeof fetch = fetch): Promise<void> {
  for (let n = 1; n <= ticket.parts; n++) {
    const part = file.slice((n - 1) * ticket.partBytes, n * ticket.partBytes);
    let res: Response | null = null;
    for (let attempt = 0; attempt < 2 && !res?.ok; attempt++) {
      res = await doFetch(`${ticket.url}/parts/${n}`, { method: "PUT", headers: { authorization: `Bearer ${ticket.token}` }, body: part }).catch(() => null);
    }
    if (!res?.ok) throw new Error(`Upload failed (${res?.status ?? "network"})`);
  }
}
