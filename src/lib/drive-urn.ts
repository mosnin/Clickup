// A file in Admetos Drive, as Operate stores it in a page's markdown:
// `![alt](urn:admetos:drive:file:<id>)`. A name, not a URL: the URL that
// shows it is made fresh, for five minutes, for a reader of its page.

const FILE_URN = /^urn:admetos:drive:file:(fil_[A-Za-z0-9]{16,40})$/;

export function driveFileId(urn: string): string | null {
  return FILE_URN.exec(urn)?.[1] ?? null;
}

export function isDriveUrn(src: string | null | undefined): src is string {
  return !!src && FILE_URN.test(src);
}
