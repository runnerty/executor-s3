import crypto = require('crypto');
import fs = require('fs');
import path = require('path');
import { pipeline } from 'stream/promises';
import {
  AbortMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
  paginateListObjectsV2
} from '@aws-sdk/client-s3';
import mime = require('mime-types');
import type { DeletedObject, ObjectCannedACL, S3ClientConfig, _Error as S3DeleteError } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Executor } from '@runnerty/module-core';
import type { EndOptions } from '@runnerty/module-core';
import { commitFile, discardFile, discardWhenCommitted, replacedFile, writtenFlags, writtenPath } from './replace-file';
import type { ReplacedFile } from './replace-file';

/** The params of a process and the config of the executor (see schema.json), interpreted. */
interface S3Params {
  /** Of the SDK v2: the SDK v3 has only one version of the API, and it is not used. */
  apiVersion?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  region?: string;
  /** The URL of a service compatible with S3 (MinIO...), instead of the one of AWS for the region. */
  endpoint?: string;
  /** Buckets in the path of the URL (`endpoint/bucket/key`) instead of in the host (`bucket.endpoint/key`). */
  forcePathStyle?: boolean | string;
  bucket?: string;
  method?: string;
  local_file?: string;
  remote_file?: string;
  /**
   * What `delete` deletes: a key, a list of keys or a pattern of names (`folder/*.txt`). Of an upload of a folder:
   * the prefix of its keys (`sitemaps/`).
   */
  remote_path?: string | string[];
  /** The folder that an upload uploads, with its subfolders. */
  local_path?: string;
  /** Of an upload of a folder: the files that are uploaded (all, without it) and the ones that are not. */
  include?: string | string[];
  exclude?: string | string[];
  /** Of an upload of a folder: the headers of the files that match a pattern (the first rule that matches). */
  rules?: Rule[];
  /** Of an upload of a folder: files at a time. */
  concurrency?: number | string;
  /** Of an upload of a folder: how a file is known to be already in S3 (and is not uploaded again). */
  compare?: 'checksum' | 'size' | 'none';
  /** The canned ACL of an upload (`ACL` is also read, as 3.x did). */
  acl?: string;
  ACL?: string;
  /** Of an upload. Without it, the type of the extension of the file. */
  ContentType?: string;
  CacheControl?: string;
}

/** The headers of the files of an upload of a folder that match a pattern. */
interface Rule {
  match: string | string[];
  ContentType?: string;
  CacheControl?: string;
}

/** What an upload of a folder gives: what it uploaded, and what was already in S3. */
interface FolderResult {
  bucket: string;
  prefix: string;
  /** Files of the folder to upload (the ones that include and exclude leave). */
  files: number;
  /** Files uploaded, and their bytes. */
  uploaded: number;
  bytes: number;
  /** Files that were already in S3, as they are: not uploaded. */
  skipped: number;
}

/** What `delete` gives as its data: the keys that were deleted and the ones that could not be. */
interface DeleteResult {
  Deleted: DeletedObject[];
  Errors: S3DeleteError[];
}

/** S3 does not take more keys in one request to delete. */
const MAX_KEYS_PER_DELETE = 1000;

/** Files at a time of an upload of a folder, without `concurrency`. */
const DEFAULT_CONCURRENCY = 32;
const MAX_CONCURRENCY = 256;

/** The failures that the message of an upload of a folder names (the rest are counted). */
const NAMED_FAILURES = 10;

/**
 * The metadata where the MD5 of a file is kept (as base64), as rclone keeps it: the ETag of a file uploaded in
 * parts is not its MD5, and a file that rclone uploaded is known as it is.
 */
const MD5_METADATA = 'md5chksum';

/** A failure that ends the process with its message as it is (and with the values of what it did, if any). */
class S3ExecutorError extends Error {
  extra?: Record<string, unknown>;
  constructor(message: string, extra?: Record<string, unknown>) {
    super(message);
    this.extra = extra;
  }
}

/** Failures of an upload of a folder that are of all its files: it stops at the first one. */
const FATAL_ERRORS = new Set([
  'NoSuchBucket',
  'InvalidBucketName',
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'AuthorizationHeaderMalformed'
]);

/** Failures in a row (nothing uploaded nor skipped between them) that stop an upload of a folder. */
const FAILURES_IN_A_ROW = 10;

/**
 * What a failure of a request says. A HEAD has no body, and the SDK only knows its status ("UnknownError"): the
 * status says it.
 */
function failureText(err: unknown): string {
  const failure = err as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  const status = failure?.$metadata?.httpStatusCode;
  const message = failure?.message;
  if (message && message !== 'UnknownError' && !/^\d+$/.test(message)) return message;
  if (status === 403) {
    return (
      'HEAD answered 403 Forbidden: the credentials are not valid, or cannot read the object (s3:GetObject). ' +
      'With "compare": "none" no HEAD is sent'
    );
  }
  return `answered ${status ?? ''} ${failure?.name ?? ''}`.replace(/\s+/g, ' ').trim();
}

/**
 * A pattern of names, as 3.x took it (with `glob-to-regexp`): `*` is any text of a name, and everything else is
 * itself. `*` does not go into subfolders: `folder/*.txt` is the `.txt` files of `folder`.
 */
const isPattern = (remotePath: string): boolean => remotePath.includes('*');

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

const patternToRegExp = (pattern: string): RegExp =>
  new RegExp('^' + pattern.split('*').map(escapeRegExp).join('[^/]*') + '$');

/**
 * A pattern of the files of a folder (include, exclude, rules): `*` is any text of a name, `?` one character,
 * `**` any number of folders (`assets/**`) and `{a,b}` any of its options. A pattern without `/` is of the name of
 * the file, in any folder (`*.xml`); with `/`, of its path from the folder (`fonts/*.woff2`).
 */
function fileMatcher(pattern: string): (relative: string) => boolean {
  const ofPath = pattern.includes('/');
  const regExp = new RegExp(`^${globSource(pattern.replace(/^\//, ''))}$`);
  return relative => regExp.test(ofPath ? relative : path.posix.basename(relative));
}

/** The regular expression of a pattern of files (see fileMatcher). The options of {a,b} are patterns too. */
function globSource(text: string): string {
  let source = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (text.startsWith('**/', i)) {
      source += '(?:.*/)?';
      i += 2;
    } else if (text.startsWith('**', i)) {
      source += '.*';
      i += 1;
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else if (char === '{' && text.indexOf('}', i) > i) {
      const end = text.indexOf('}', i);
      source +=
        '(?:' +
        text
          .slice(i + 1, end)
          .split(',')
          .map(globSource)
          .join('|') +
        ')';
      i = end;
    } else source += escapeRegExp(char);
  }
  return source;
}

/** A list of patterns: whether a file matches any of them. */
function filesMatcher(patterns: string | string[] | undefined): ((relative: string) => boolean) | undefined {
  const list = ([] as (string | undefined)[]).concat(patterns).filter((item): item is string => !!item);
  if (!list.length) return undefined;
  const matchers = list.map(fileMatcher);
  return relative => matchers.some(matches => matches(relative));
}

/** The type of a file by its extension, as `aws s3 cp` and rclone send it (undefined: S3 gives its default). */
const contentTypeOf = (file: string): string | undefined => mime.contentType(path.extname(file)) || undefined;

/**
 * The files that failed, by their reason (the keys that are not valid fail every file with the same one): the
 * first ten files are named, and the rest are counted.
 */
function failuresText(failures: { key: string; reason: string }[]): string {
  const byReason = new Map<string, string[]>();
  for (const { key, reason } of failures) byReason.set(reason, [...(byReason.get(reason) || []), key]);
  let named = 0;
  const said: string[] = [];
  for (const [reason, keys] of byReason) {
    const shown = keys.slice(0, Math.max(1, NAMED_FAILURES - named));
    named += shown.length;
    const more = keys.length > shown.length ? ` and ${keys.length - shown.length} more` : '';
    said.push(`${shown.join(', ')}${more} (${reason})`);
  }
  return said.join('; ');
}

/** The counts of an upload of a folder, as values of the process (PROCESS_EXEC_FILES...). */
const countsOf = (result: FolderResult): Record<string, number> => ({
  files: result.files,
  uploaded: result.uploaded,
  skipped: result.skipped,
  bytes: result.bytes
});

/** What says that a file has not changed: its size, its time of change and its inode. */
const versionOf = (stat: fs.Stats): string => `${stat.size}:${stat.mtimeMs}:${stat.ino}`;

/** The MD5 of a file, as hex (the ETag of S3) and as base64 (the metadata of rclone). */
async function md5Of(file: string, signal: AbortSignal): Promise<{ hex: string; base64: string }> {
  const hash = crypto.createHash('md5');
  for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk as Buffer);
  const digest = hash.digest();
  return { hex: digest.toString('hex'), base64: digest.toString('base64') };
}

/** The files of a folder and of its subfolders, by their path from it (with `/`). A link to a folder is not followed. */
async function filesOf(folder: string): Promise<{ file: string; relative: string; size: number }[]> {
  const found: { file: string; relative: string; size: number }[] = [];
  const walk = async (dir: string, relative: string): Promise<void> => {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(file, name);
      else if (entry.isFile() || entry.isSymbolicLink()) {
        const stat = await fs.promises.stat(file).catch(() => undefined);
        if (stat?.isFile()) found.push({ file, relative: name, size: stat.size });
      }
    }
  };
  await walk(folder, '');
  return found.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
}

/**
 * One execution of the process: a retry is another one. A killed execution is marked as ended and its requests
 * are aborted, so what it was doing neither goes on nor ends the process (or the retry that follows) later.
 */
interface Attempt {
  ended: boolean;
  abort: AbortController;
  /** The local file of a download, while it is not complete (see replacedFile). */
  file?: ReplacedFile;
  /** The local file of a download, while it is made: a kill waits for it, to remove it. */
  opening?: Promise<ReplacedFile>;
}

class s3Executor extends Executor<S3Params> {
  /** The execution that is running (or the last one). */
  attempt?: Attempt;

  /** The client of the SDK for the config of the executor. `sockets`: connections at a time (50 by default). */
  createClient(params: S3Params, sockets?: number): S3Client {
    const config: S3ClientConfig = {
      region: params.region,
      // As the SDK v2 did: the request of a bucket of another region goes to its region.
      followRegionRedirects: true,
      // As the SDK v2 did: checksums only where S3 asks for them (services compatible with S3 may not take them).
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED'
    };
    // Without both keys, the SDK looks for the credentials where AWS says (environment, ~/.aws, a role...).
    if (params.accessKeyId && params.secretAccessKey) {
      config.credentials = { accessKeyId: params.accessKeyId, secretAccessKey: params.secretAccessKey };
    }
    if (params.endpoint) config.endpoint = params.endpoint;
    if (params.forcePathStyle !== undefined) {
      config.forcePathStyle = params.forcePathStyle === true || params.forcePathStyle === 'true';
    }
    if (sockets && sockets > 50) {
      config.requestHandler = { httpAgent: { maxSockets: sockets }, httpsAgent: { maxSockets: sockets } };
    }
    return new S3Client(config);
  }

  override async exec(params: S3Params): Promise<void> {
    // Everything of an execution is in this call: a retry, which is another call, starts as the first one did.
    const attempt: Attempt = { ended: false, abort: new AbortController() };
    this.attempt = attempt;
    if (!params.bucket) {
      this.endWithError('S3 bucket is not defined.', attempt);
      return;
    }

    let action: (client: S3Client, params: S3Params, attempt: Attempt) => Promise<unknown>;
    let errorPrefix: string;
    let sockets: number | undefined;
    switch (params.method) {
      case 'upload':
        if (params.local_path !== undefined) {
          const concurrency = this.concurrencyOf(params, attempt);
          if (concurrency === undefined) return;
          action = this.uploadFolder.bind(this);
          errorPrefix = 'S3 upload folder Error';
          // (one part of a file at a time: see uploadFolder)
          sockets = concurrency;
        } else {
          action = this.upload.bind(this);
          errorPrefix = 'S3 upload file Error';
        }
        break;
      case 'delete':
        action = this.delete.bind(this);
        errorPrefix = 'S3 delete Error';
        break;
      case 'download':
        action = this.download.bind(this);
        errorPrefix = 'S3 download file Error';
        break;
      default:
        this.endWithError(`S3 method not accepted: ${params.method}`, attempt);
        return;
    }

    const client = this.createClient(params, sockets);
    // Every request of the client is cut by the kill, also the ones that the SDK sends by itself: the PutObject
    // of lib-storage (a file of one part) and its parts go without an abort signal, and when `destroy` cut their
    // connection the SDK took it as an error of the network and sent them again, after the kill. Except the one
    // that undoes a killed multipart upload, which has to go after the kill (or its parts would stay in S3).
    const send = client.send.bind(client) as (command: unknown, options?: object) => Promise<unknown>;
    client.send = ((command: unknown, options?: object) =>
      command instanceof AbortMultipartUploadCommand
        ? send(command, options)
        : send(command, { ...options, abortSignal: attempt.abort.signal })) as unknown as S3Client['send'];
    let data: unknown;
    try {
      data = await action(client, params, attempt);
      // (killed meanwhile: what the action did is not its result)
      if (attempt.ended) return;
    } catch (err) {
      this.endWithError(
        err instanceof S3ExecutorError ? err.message : `${errorPrefix}: ${err}`,
        attempt,
        err instanceof S3ExecutorError ? err.extra : undefined
      );
      return;
    } finally {
      client.destroy();
    }
    // (a killed execution was ended by kill)
    if (attempt.ended) return;
    attempt.ended = true;
    // An upload of a folder gives its counts as values too: PROCESS_EXEC_FILES, PROCESS_EXEC_UPLOADED...
    const extra = params.method === 'upload' && params.local_path !== undefined ? (data as FolderResult) : undefined;
    this.end({
      end: 'end',
      data_output: data as Record<string, unknown> | undefined,
      ...(extra && { extra_output: countsOf(extra) })
    });
  }

  /** The `concurrency` of an upload of a folder, or undefined when it is not valid (the process has failed). */
  concurrencyOf(params: S3Params, attempt: Attempt): number | undefined {
    if (params.concurrency === undefined || params.concurrency === '') return DEFAULT_CONCURRENCY;
    const concurrency = Number(params.concurrency);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
      this.endWithError(
        `S3 upload folder Error: concurrency must be a whole number from 1 to ${MAX_CONCURRENCY}: ${params.concurrency}`,
        attempt
      );
      return undefined;
    }
    return concurrency;
  }

  /** Killed (its timeout, or its chain stopped): the transfer, or the request, is cut. */
  override kill(params: S3Params, reason?: unknown, options?: EndOptions): void | Promise<void> {
    const attempt = this.attempt;
    if (!attempt) return super.kill(params, reason, options);
    attempt.ended = true;
    attempt.abort.abort();
    // What a download wrote of its local file is removed before the process ends. A copy over the file that has
    // started is not stopped: the kill waits for it, and one that fails says in the error where the complete file
    // is (see discardWhenCommitted). (An isolated executor ends its process as soon as it ends: what is left to do
    // after that is not done.)
    const discard = async (): Promise<EndOptions | undefined> => {
      const file = attempt.file;
      attempt.file = undefined;
      if (!file) return options;
      const warn = (message: string): void => {
        this.logger.log('warn', `${this.processId} killed: ${message}`);
      };
      await discardWhenCommitted(file, warn);
      if (!file.cut) return options;
      warn(file.cut.message);
      return { ...options, err_output: `${this.processId} - killed: ${reason}. ${file.cut.message}` };
    };
    // (its file is being made: once it is)
    const discarded = attempt.opening ? attempt.opening.then(discard, discard) : discard();
    return discarded.then(ending => super.kill(params, reason, ending));
  }

  async upload(client: S3Client, params: S3Params, attempt: Attempt): Promise<Record<string, unknown>> {
    const upload = new Upload({
      client,
      abortController: attempt.abort,
      params: {
        Bucket: params.bucket,
        Key: params.remote_file,
        Body: fs.createReadStream(params.local_file as string),
        ACL: (params.acl || params.ACL || undefined) as ObjectCannedACL | undefined,
        // (the type of the name that it gets in S3, or of the local one)
        ContentType:
          params.ContentType ||
          contentTypeOf(params.remote_file || '') ||
          contentTypeOf(params.local_file || '') ||
          undefined,
        CacheControl: params.CacheControl || undefined
      }
    });
    const result: Record<string, unknown> = { ...(await upload.done()) };
    // As the SDK v2 gave it: without the metadata of the request, and with `key` too.
    delete result.$metadata;
    return { ...result, key: result.Key };
  }

  /**
   * Uploads the files of a folder, `concurrency` at a time, with the keys of their paths after the prefix of
   * `remote_path`. A file that is already in S3 as it is (`compare`) is not uploaded again: a retry, or the next
   * upload of a folder that changes in part, only sends what changed. The failures of some files do not stop the
   * others: the process fails at the end, with them. A failure that is of every file (the bucket does not exist,
   * the credentials are not valid), or ten in a row, stops it.
   *
   * Memory: one part of a file at a time (5 MB), for each file at a time.
   */
  async uploadFolder(client: S3Client, params: S3Params, attempt: Attempt): Promise<FolderResult> {
    const signal = attempt.abort.signal;
    const folder = params.local_path;
    if (typeof folder !== 'string' || folder === '') {
      throw new S3ExecutorError('S3 upload folder Error: local_path is empty.');
    }
    const stat = await fs.promises.stat(folder).catch(() => undefined);
    if (!stat?.isDirectory()) throw new S3ExecutorError(`S3 upload folder Error: ${folder} is not a folder.`);
    const compare = params.compare || 'checksum';
    if (!['checksum', 'size', 'none'].includes(compare)) {
      throw new S3ExecutorError(`S3 upload folder Error: compare must be checksum, size or none: ${compare}`);
    }
    if (params.remote_path !== undefined && typeof params.remote_path !== 'string') {
      throw new S3ExecutorError('S3 upload folder Error: remote_path is the prefix of the keys: a text.');
    }
    const concurrency = this.concurrencyOf(params, attempt) as number;
    // (`/in/`, `in`, `./in//` are the prefix `in/`)
    const segments = (params.remote_path || '').split('/').filter(segment => segment !== '' && segment !== '.');
    const prefix = segments.length ? `${segments.join('/')}/` : '';
    const included = filesMatcher(params.include);
    const excluded = filesMatcher(params.exclude);
    const rules = (Array.isArray(params.rules) ? params.rules : [])
      .filter(rule => rule && typeof rule === 'object')
      .map(rule => ({ rule, matches: filesMatcher(rule.match) }));
    const acl = (params.acl || params.ACL || undefined) as ObjectCannedACL | undefined;

    const files = (await filesOf(folder)).filter(
      ({ relative }) => (!included || included(relative)) && !excluded?.(relative)
    );
    const result: FolderResult = {
      bucket: params.bucket as string,
      prefix,
      files: files.length,
      uploaded: 0,
      skipped: 0,
      bytes: 0
    };
    const failures: { key: string; reason: string }[] = [];
    let inARow = 0;
    let stopped: string | undefined;

    const send = async ({ file, relative }: (typeof files)[number]): Promise<void> => {
      const key = prefix + relative;
      const before = await fs.promises.stat(file);
      // The object first: a file is read (for its MD5) only when it is compared by it, or uploaded.
      let head;
      if (compare !== 'none') {
        try {
          head = await client.send(new HeadObjectCommand({ Bucket: params.bucket, Key: key }), { abortSignal: signal });
        } catch (err) {
          if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw err;
        }
      }
      const sameSize = head?.ContentLength === before.size;
      const md5 = compare === 'checksum' ? await md5Of(file, signal) : undefined;
      if (
        head &&
        sameSize &&
        (compare === 'size' ||
          head.Metadata?.[MD5_METADATA] === md5?.base64 ||
          head.ETag?.replace(/"/g, '') === md5?.hex)
      ) {
        result.skipped++;
        return;
      }
      const rule = rules.find(({ matches }) => matches?.(relative))?.rule;
      // (lib-storage sets the `onabort` of the signal for each Upload, and only the last one is called: a kill
      // still cuts every upload, as every request of the client goes with the signal, see exec)
      await new Upload({
        client,
        abortController: attempt.abort,
        // One part at a time: with 4, 32 files of 60 MB at a time held 1.1 GB.
        queueSize: 1,
        params: {
          Bucket: params.bucket,
          Key: key,
          Body: fs.createReadStream(file),
          ACL: acl,
          ContentType: rule?.ContentType || params.ContentType || contentTypeOf(file),
          CacheControl: rule?.CacheControl || params.CacheControl || undefined,
          Metadata: md5 ? { [MD5_METADATA]: md5.base64 } : undefined
        }
      }).done();
      // A file that changed while it was read is not what S3 has, nor what its MD5 says: it is not left there.
      const after = await fs.promises.stat(file).catch(() => undefined);
      if (!after || versionOf(after) !== versionOf(before)) {
        if (md5) {
          await client
            .send(new DeleteObjectCommand({ Bucket: params.bucket, Key: key }), { abortSignal: signal })
            .catch(() => undefined);
        }
        throw new Error('it changed while it was uploaded: upload it again');
      }
      result.uploaded++;
      result.bytes += before.size;
    };

    // `concurrency` files at a time, in the order of their paths.
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < files.length && !signal.aborted && !stopped) {
        const item = files[next++];
        try {
          await send(item);
          inARow = 0;
        } catch (err) {
          if (signal.aborted) return;
          const reason = failureText(err);
          failures.push({ key: prefix + item.relative, reason });
          const failure = `${prefix + item.relative} (${reason})`;
          inARow++;
          if (FATAL_ERRORS.has((err as Error).name)) stopped = failure;
          else if (inARow >= FAILURES_IN_A_ROW)
            stopped = `${FAILURES_IN_A_ROW} files failed in a row, the last ${failure}`;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, worker));
    signal.throwIfAborted();

    const done = `${result.uploaded} uploaded, ${result.skipped} already in S3`;
    if (stopped) {
      const notTried = files.length - next;
      throw new S3ExecutorError(
        `S3 upload folder Error: stopped: ${stopped} (${done}, ${failures.length} failed` +
          `${notTried ? `, ${notTried} not tried` : ''} of ${files.length} files)`,
        countsOf(result)
      );
    }
    if (failures.length) {
      throw new S3ExecutorError(
        `S3 upload folder Error: ${failures.length} of ${files.length} files could not be uploaded ` +
          `(${done}): ${failuresText(failures)}`,
        countsOf(result)
      );
    }
    return result;
  }

  async download(client: S3Client, params: S3Params, attempt: Attempt): Promise<void> {
    const abortSignal = attempt.abort.signal;
    const file = params.local_file as string;
    // The object first: if it is not there, no local file is created.
    const object = await client.send(new GetObjectCommand({ Bucket: params.bucket, Key: params.remote_file }), {
      abortSignal
    });
    // It is written to a temporary file next to the local file, which takes its place when it is complete: a
    // download cut in the middle, one that cannot be written, or a kill, leave the file that was there as it was (a
    // part of it would be taken as the whole). Each execution has its own: a retry does not write in it.
    const body = object.Body as NodeJS.ReadableStream & { destroy?: () => void };
    let output: ReplacedFile;
    try {
      attempt.opening = replacedFile(file).then(one => (attempt.file = one));
      output = await attempt.opening;
      attempt.opening = undefined;
    } catch (err) {
      attempt.opening = undefined;
      // (the body is not read: its connection is released)
      body.destroy?.();
      throw err;
    }
    try {
      // (killed while it was opened: the kill has removed it)
      abortSignal.throwIfAborted();
      // (a kill that removes the temporary file before it is opened: it is not created again)
      await pipeline(body, fs.createWriteStream(writtenPath(output), { flags: writtenFlags(output) }), {
        signal: abortSignal
      });
      // (killed while it was written: the file is not replaced)
      abortSignal.throwIfAborted();
      await commitFile(output, abortSignal);
      // (complete: a kill that comes later does not remove it)
      attempt.file = undefined;
    } catch (err) {
      attempt.file = undefined;
      // What was written of the object is not left: its temporary file. (Written in place, only a file that it
      // created, unless a retry is writing it by now: a file that was there, a pipe or a device are left. The
      // error of the download is the one of the process, not one of removing it.)
      discardFile(output, this.attempt === attempt);
      body.destroy?.();
      throw err;
    }
  }

  async delete(client: S3Client, params: S3Params, attempt: Attempt): Promise<DeleteResult | undefined> {
    const abortSignal = attempt.abort.signal;
    const remotePath = params.remote_path;
    let keys: string[];
    if (typeof remotePath === 'string' && isPattern(remotePath)) {
      keys = await this.matchingKeys(client, params.bucket as string, remotePath);
    } else {
      keys = ([] as (string | undefined)[]).concat(remotePath).filter((key): key is string => !!key);
    }
    if (!keys.length) return undefined;

    const result: DeleteResult = { Deleted: [], Errors: [] };
    for (let i = 0; i < keys.length; i += MAX_KEYS_PER_DELETE) {
      const objects = keys.slice(i, i + MAX_KEYS_PER_DELETE).map(Key => ({ Key }));
      // (a killed deletion does not go on with the next files)
      abortSignal.throwIfAborted();
      const res = await client.send(new DeleteObjectsCommand({ Bucket: params.bucket, Delete: { Objects: objects } }), {
        abortSignal
      });
      result.Deleted.push(...(res.Deleted || []));
      result.Errors.push(...(res.Errors || []));
    }
    if (result.Errors.length) {
      const failed = result.Errors.map(e => `${e.Key} (${e.Code}: ${e.Message})`).join(', ');
      throw new S3ExecutorError(
        `S3 delete Error: ${result.Errors.length} of ${keys.length} files could not be deleted: ${failed}`
      );
    }
    return result;
  }

  /** The keys of the folder of a pattern whose names match it. */
  async matchingKeys(client: S3Client, bucket: string, pattern: string): Promise<string[]> {
    const dirName = path.posix.dirname(pattern);
    if (isPattern(dirName)) throw new S3ExecutorError('Glob only applicable to filenames.');

    // The files of the folder, not the ones of its subfolders (nor of other folders whose name starts the same).
    const prefix = dirName === '.' ? '' : `${dirName}/`;
    const nameRegExp = patternToRegExp(path.posix.basename(pattern));
    const keys: string[] = [];
    for await (const page of paginateListObjectsV2({ client }, { Bucket: bucket, Prefix: prefix, Delimiter: '/' })) {
      for (const object of page.Contents || []) {
        if (object.Key && nameRegExp.test(object.Key.slice(prefix.length))) keys.push(object.Key);
      }
    }
    return keys;
  }

  endWithError(message: string, attempt: Attempt, extra?: Record<string, unknown>): void {
    // (a killed execution was ended by kill)
    if (attempt.ended) return;
    attempt.ended = true;
    this.end({ end: 'error', messageLog: message, err_output: message, ...(extra && { extra_output: extra }) });
  }
}

// Runnerty loads the class that the module exports: module.exports = s3Executor.
export = s3Executor;
