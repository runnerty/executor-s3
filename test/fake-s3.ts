import http from 'node:http';
import type { AddressInfo } from 'node:net';

/** A request that the server received. */
export interface SeenRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
}

const xmlEscape = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const xmlUnescape = (text: string): string =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

/**
 * A server that answers as S3 does (path style: /bucket/key) to what the executor asks: PutObject, the
 * multipart upload, GetObject, ListObjectsV2 (with pages) and DeleteObjects (at most 1000 keys). The SDK of AWS
 * talks to it as it does to S3.
 */
export class FakeS3 {
  buckets = new Map<string, Map<string, Buffer>>();
  requests: SeenRequest[] = [];
  /** Keys of a list page (S3 gives 1000). */
  maxKeys = 1000;
  /** Keys that DeleteObjects does not delete, with AccessDenied. */
  denied = new Set<string>();
  /** The next requests that fail, with AccessDenied (403, which the SDK does not retry). */
  failNext = 0;
  /** How the next objects are served: half of each one, and the rest `ms` later ('cut': the connection is cut). */
  slowObjects: (number | 'cut')[] = [];
  /**
   * The next requests are handled this many milliseconds after they have been received whole, one number for each,
   * as on a slow network. A request whose client has gone by then is not handled: it never reached S3.
   */
  delays: number[] = [];
  /** Requests that have started to arrive (handled or not). */
  received = 0;
  private uploads = new Map<string, Map<number, Buffer>>();
  private server = http.createServer((req, res) => {
    this.received++;
    const delay = this.delays.shift();
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (!delay) return this.handle(req, Buffer.concat(chunks), res);
      setTimeout(() => {
        if (!res.socket || res.socket.destroyed) return;
        this.handle(req, Buffer.concat(chunks), res);
      }, delay);
    });
  });
  endpoint = '';

  async start(): Promise<this> {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.endpoint = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }

  bucket(name: string): Map<string, Buffer> {
    if (!this.buckets.has(name)) this.buckets.set(name, new Map());
    return this.buckets.get(name) as Map<string, Buffer>;
  }

  private handle(req: http.IncomingMessage, body: Buffer, res: http.ServerResponse): void {
    const url = new URL(req.url as string, 'http://s3');
    const [, bucketName, ...keyParts] = url.pathname.split('/');
    const key = decodeURIComponent(keyParts.join('/'));
    const query = url.searchParams;
    this.requests.push({ method: req.method as string, path: url.pathname, query, headers: req.headers });

    const error = (status: number, code: string, message: string): void => {
      res.writeHead(status, { 'content-type': 'application/xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`);
    };
    const xml = (content: string): void => {
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?>${content}`);
    };

    if (this.failNext > 0) {
      this.failNext--;
      return error(403, 'AccessDenied', 'Access Denied');
    }
    const bucket = this.buckets.get(bucketName);
    if (!bucket) return error(404, 'NoSuchBucket', 'The specified bucket does not exist');

    if (req.method === 'PUT' && query.has('uploadId')) {
      this.uploads.get(query.get('uploadId') as string)?.set(Number(query.get('partNumber')), body);
      res.writeHead(200, { etag: `"part${query.get('partNumber')}"` });
      res.end();
      return;
    }
    if (req.method === 'PUT') {
      bucket.set(key, body);
      res.writeHead(200, { etag: '"etag-of-put"' });
      res.end();
      return;
    }
    if (req.method === 'POST' && query.has('uploads')) {
      const uploadId = `upload${this.uploads.size + 1}`;
      this.uploads.set(uploadId, new Map());
      return xml(
        `<InitiateMultipartUploadResult><Bucket>${bucketName}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`
      );
    }
    if (req.method === 'POST' && query.has('uploadId')) {
      const parts = this.uploads.get(query.get('uploadId') as string) as Map<number, Buffer>;
      bucket.set(key, Buffer.concat([...parts.keys()].sort((a, b) => a - b).map(n => parts.get(n) as Buffer)));
      return xml(
        `<CompleteMultipartUploadResult><Location>http://s3/${bucketName}/${xmlEscape(key)}</Location><Bucket>${bucketName}</Bucket><Key>${xmlEscape(key)}</Key><ETag>"etag-of-multipart"</ETag></CompleteMultipartUploadResult>`
      );
    }
    if (req.method === 'DELETE' && query.has('uploadId')) {
      this.uploads.delete(query.get('uploadId') as string);
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === 'GET' && key) {
      const object = bucket.get(key);
      if (!object) return error(404, 'NoSuchKey', 'The specified key does not exist.');
      res.writeHead(200, { 'content-length': object.length, etag: '"etag"' });
      const slow = this.slowObjects.shift();
      if (slow === undefined) {
        res.end(object);
        return;
      }
      const half = Math.floor(object.length / 2);
      res.write(object.subarray(0, half));
      setTimeout(
        () => (slow === 'cut' ? res.destroy() : !res.destroyed && res.end(object.subarray(half))),
        slow === 'cut' ? 30 : slow
      );
      return;
    }
    if (req.method === 'GET' && query.get('list-type') === '2') {
      const prefix = query.get('prefix') || '';
      const delimiter = query.get('delimiter') || '';
      const after = query.get('continuation-token') || '';
      const keys = [...bucket.keys()]
        .filter(k => k.startsWith(prefix) && (!delimiter || !k.slice(prefix.length).includes(delimiter)))
        .sort()
        .filter(k => k > after);
      const page = keys.slice(0, this.maxKeys);
      const truncated = keys.length > page.length;
      return xml(
        `<ListBucketResult><Name>${bucketName}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount>` +
          `<MaxKeys>${this.maxKeys}</MaxKeys><IsTruncated>${truncated}</IsTruncated>` +
          (truncated ? `<NextContinuationToken>${xmlEscape(page[page.length - 1])}</NextContinuationToken>` : '') +
          page
            .map(k => `<Contents><Key>${xmlEscape(k)}</Key><Size>${bucket.get(k)?.length}</Size></Contents>`)
            .join('') +
          `</ListBucketResult>`
      );
    }
    if (req.method === 'POST' && query.has('delete')) {
      const keys = [...body.toString().matchAll(/<Key>(.*?)<\/Key>/g)].map(m => xmlUnescape(m[1]));
      if (keys.length > 1000) return error(400, 'MalformedXML', 'The XML you provided was not well-formed');
      const deleted: string[] = [];
      const errors: string[] = [];
      for (const k of keys) {
        if (this.denied.has(k)) {
          errors.push(
            `<Error><Key>${xmlEscape(k)}</Key><Code>AccessDenied</Code><Message>Access Denied</Message></Error>`
          );
        } else {
          bucket.delete(k);
          deleted.push(`<Deleted><Key>${xmlEscape(k)}</Key></Deleted>`);
        }
      }
      return xml(`<DeleteResult>${deleted.join('')}${errors.join('')}</DeleteResult>`);
    }
    error(400, 'NotImplemented', `${req.method} ${req.url}`);
  }
}
