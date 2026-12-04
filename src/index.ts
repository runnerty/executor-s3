import fs = require('fs');
import path = require('path');
import { pipeline } from 'stream/promises';
import {
  AbortMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  S3Client,
  paginateListObjectsV2
} from '@aws-sdk/client-s3';
import type { DeletedObject, ObjectCannedACL, S3ClientConfig, _Error as S3DeleteError } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Executor } from '@runnerty/module-core';
import type { EndOptions } from '@runnerty/module-core';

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
  /** What `delete` deletes: a key, a list of keys or a pattern of names (`folder/*.txt`). */
  remote_path?: string | string[];
  /** The canned ACL of an upload (`ACL` is also read, as 3.x did). */
  acl?: string;
  ACL?: string;
  ContentType?: string;
}

/** What `delete` gives as its data: the keys that were deleted and the ones that could not be. */
interface DeleteResult {
  Deleted: DeletedObject[];
  Errors: S3DeleteError[];
}

/** S3 does not take more keys in one request to delete. */
const MAX_KEYS_PER_DELETE = 1000;

/** A failure that ends the process with its message as it is. */
class S3ExecutorError extends Error {}

/**
 * A pattern of names, as 3.x took it (with `glob-to-regexp`): `*` is any text of a name, and everything else is
 * itself. `*` does not go into subfolders: `folder/*.txt` is the `.txt` files of `folder`.
 */
const isPattern = (remotePath: string): boolean => remotePath.includes('*');

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

const patternToRegExp = (pattern: string): RegExp =>
  new RegExp('^' + pattern.split('*').map(escapeRegExp).join('[^/]*') + '$');

/**
 * One execution of the process: a retry is another one. A killed execution is marked as ended and its requests
 * are aborted, so what it was doing neither goes on nor ends the process (or the retry that follows) later.
 */
interface Attempt {
  ended: boolean;
  abort: AbortController;
}

class s3Executor extends Executor<S3Params> {
  /** The execution that is running (or the last one). */
  attempt?: Attempt;

  /** The client of the SDK for the config of the executor. */
  createClient(params: S3Params): S3Client {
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
    switch (params.method) {
      case 'upload':
        action = this.upload.bind(this);
        errorPrefix = 'S3 upload file Error';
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

    const client = this.createClient(params);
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
    } catch (err) {
      this.endWithError(err instanceof S3ExecutorError ? err.message : `${errorPrefix}: ${err}`, attempt);
      return;
    } finally {
      client.destroy();
    }
    // (a killed execution was ended by kill)
    if (attempt.ended) return;
    attempt.ended = true;
    this.end({ end: 'end', data_output: data as Record<string, unknown> | undefined });
  }

  /** Killed (its timeout, or its chain stopped): the transfer, or the request, is cut. */
  override kill(params: S3Params, reason?: unknown, options?: EndOptions): void | Promise<void> {
    const attempt = this.attempt;
    if (attempt) {
      attempt.ended = true;
      attempt.abort.abort();
    }
    return super.kill(params, reason, options);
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
        ContentType: params.ContentType || undefined
      }
    });
    const result: Record<string, unknown> = { ...(await upload.done()) };
    // As the SDK v2 gave it: without the metadata of the request, and with `key` too.
    delete result.$metadata;
    return { ...result, key: result.Key };
  }

  async download(client: S3Client, params: S3Params, attempt: Attempt): Promise<void> {
    const abortSignal = attempt.abort.signal;
    const file = params.local_file as string;
    // The object first: if it is not there, no local file is created.
    const object = await client.send(new GetObjectCommand({ Bucket: params.bucket, Key: params.remote_file }), {
      abortSignal
    });
    try {
      await pipeline(object.Body as NodeJS.ReadableStream, fs.createWriteStream(file), { signal: abortSignal });
    } catch (err) {
      // A download cut in the middle (or killed) leaves no file: a part of it would be taken as the whole.
      // (unless a retry has started by now: the file is the one that it is writing)
      if (this.attempt === attempt) fs.rmSync(file, { force: true });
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

  endWithError(message: string, attempt: Attempt): void {
    // (a killed execution was ended by kill)
    if (attempt.ended) return;
    attempt.ended = true;
    this.end({ end: 'error', messageLog: message, err_output: message });
  }
}

// Runnerty loads the class that the module exports: module.exports = s3Executor.
export = s3Executor;
