import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExecutorProcess } from '@runnerty/module-core';
import S3Executor = require('../src/index');
import { FakeS3 } from './fake-s3';

const s3 = new FakeS3();
let tmpDir = '';

before(async () => {
  await s3.start();
  // Nothing of the machine where the tests run: no credentials nor config of AWS.
  for (const name of Object.keys(process.env).filter(n => n.startsWith('AWS_'))) delete process.env[name];
  process.env.AWS_SHARED_CREDENTIALS_FILE = path.join(os.tmpdir(), 'runnerty-s3-test-none');
  process.env.AWS_CONFIG_FILE = path.join(os.tmpdir(), 'runnerty-s3-test-none');
  process.env.AWS_EC2_METADATA_DISABLED = 'true';
});

after(() => s3.stop());

beforeEach(() => {
  s3.buckets.clear();
  s3.bucket('my-bucket');
  s3.requests = [];
  s3.denied.clear();
  s3.failNext = 0;
  s3.slowObjects = [];
  s3.delays = [];
  s3.received = 0;
  s3.maxKeys = 1000;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runnerty-s3-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
});

const config = (): Record<string, unknown> => ({
  id: 's3_default',
  type: '@runnerty-executor-s3',
  apiVersion: '2006-03-01',
  accessKeyId: 'CONFIGKEY',
  secretAccessKey: 'config-secret',
  region: 'eu-west-1',
  bucket: 'my-bucket',
  endpoint: s3.endpoint,
  forcePathStyle: true
});

// Drives the executor the way runnerty does: execMain(resolve, reject), and a retry after an error.
function run(
  exec: Record<string, unknown>,
  over: Partial<ExecutorProcess> = {},
  executorConfig: Record<string, unknown> = config()
) {
  const state = { ended: 0, errored: 0, retried: 0 };
  const proc: ExecutorProcess = {
    id: 'P',
    name: 'P',
    uId: 'P_uid',
    exec: { id: 's3_default', ...exec },
    values: () => ({}),
    loadExecutorConfig: () => Promise.resolve(executorConfig),
    end: async () => {
      state.ended++;
    },
    error: async () => {
      state.errored++;
    },
    retry: () => {
      state.retried++;
    },
    time_out: () => {},
    ...over
  };
  const executor = new S3Executor({
    logger: { log: () => {} },
    checkExecutorParams: () => {},
    runtime: {},
    process: proc
  });
  const settled = new Promise<string>(resolve => {
    executor.execMain(
      () => resolve('resolved'),
      () => resolve('rejected')
    );
  });
  return { executor, process: proc as any, state, settled };
}

const localFile = (name: string, content?: string | Buffer): string => {
  const file = path.join(tmpDir, name);
  if (content !== undefined) fs.writeFileSync(file, content);
  return file;
};

const put = (...keys: string[]): void => {
  for (const key of keys) s3.bucket('my-bucket').set(key, Buffer.from(`content of ${key}`));
};

const remaining = (): string[] => [...s3.bucket('my-bucket').keys()].sort();

describe('upload', () => {
  test('the file is uploaded, and its location is the data of the process', async () => {
    const { settled, state, process } = run({
      method: 'upload',
      local_file: localFile('up.txt', 'hello'),
      remote_file: 'dir_one/dir_two/test_up.txt'
    });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
    assert.equal(s3.bucket('my-bucket').get('dir_one/dir_two/test_up.txt')?.toString(), 'hello');
    const output = JSON.parse(process.data_output);
    assert.equal(output.Location, `${s3.endpoint}/my-bucket/dir_one/dir_two/test_up.txt`);
    assert.equal(output.Bucket, 'my-bucket');
    assert.equal(output.Key, 'dir_one/dir_two/test_up.txt');
    assert.equal(output.key, 'dir_one/dir_two/test_up.txt');
    assert.equal(output.ETag, '"etag-of-put"');
    assert.equal(output.$metadata, undefined);
  });

  test('the acl of the schema and the ContentType are sent', async () => {
    // (3.x read `ACL`, not the `acl` of its schema: it was not sent)
    const { settled } = run({
      method: 'upload',
      local_file: localFile('up.csv', 'a;b'),
      remote_file: 'up.csv',
      acl: 'public-read',
      ContentType: 'text/csv'
    });
    assert.equal(await settled, 'resolved');
    const putRequest = s3.requests.find(r => r.method === 'PUT');
    assert.equal(putRequest?.headers['x-amz-acl'], 'public-read');
    assert.equal(putRequest?.headers['content-type'], 'text/csv');
  });

  test('`ACL`, as 3.x read it, is sent too', async () => {
    const { settled } = run({
      method: 'upload',
      local_file: localFile('up.txt', 'x'),
      remote_file: 'up.txt',
      ACL: 'private'
    });
    assert.equal(await settled, 'resolved');
    assert.equal(s3.requests.find(r => r.method === 'PUT')?.headers['x-amz-acl'], 'private');
  });

  test('a big file is uploaded in parts', async () => {
    const content = Buffer.alloc(12 * 1024 * 1024, 'abcdefghij');
    const { settled, process } = run({
      method: 'upload',
      local_file: localFile('big.bin', content),
      remote_file: 'big.bin'
    });
    assert.equal(await settled, 'resolved');
    assert.ok(s3.bucket('my-bucket').get('big.bin')?.equals(content));
    assert.equal(s3.requests.filter(r => r.method === 'PUT' && r.query.has('partNumber')).length, 3);
    assert.equal(JSON.parse(process.data_output).Key, 'big.bin');
  });

  test('a local file that does not exist fails the process, once', async () => {
    const { settled, state, process } = run({
      method: 'upload',
      local_file: localFile('missing.txt'),
      remote_file: 'up.txt'
    });
    assert.equal(await settled, 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(process.err_output, /^S3 upload file Error: .*ENOENT/);
    assert.deepEqual(remaining(), []);
  });
});

describe('download', () => {
  test('the object is written to the local file', async () => {
    put('test.txt');
    const target = localFile('down.txt');
    const { settled, state } = run({ method: 'download', remote_file: 'test.txt', local_file: target });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 0, retried: 0 });
    assert.equal(fs.readFileSync(target, 'utf8'), 'content of test.txt');
  });

  test('an object that does not exist fails the process, and no local file is left', async () => {
    // (3.x created the local file before asking for the object: an empty file stayed)
    const target = localFile('down.txt');
    const { settled, state, process } = run({ method: 'download', remote_file: 'nope.txt', local_file: target });
    assert.equal(await settled, 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
    assert.match(process.err_output, /^S3 download file Error: NoSuchKey/);
    assert.equal(fs.existsSync(target), false);
  });

  test('a local folder that does not exist fails the process', async () => {
    put('test.txt');
    const target = path.join(tmpDir, 'no', 'down.txt');
    const { settled, process } = run({ method: 'download', remote_file: 'test.txt', local_file: target });
    assert.equal(await settled, 'rejected');
    assert.match(process.err_output, /^S3 download file Error: .*ENOENT/);
  });
});

describe('delete', () => {
  test('one key', async () => {
    put('folder_test/foo.txt', 'folder_test/bar.txt');
    const { settled, process } = run({ method: 'delete', remote_path: 'folder_test/foo.txt' });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(remaining(), ['folder_test/bar.txt']);
    assert.deepEqual(JSON.parse(process.data_output), { Deleted: [{ Key: 'folder_test/foo.txt' }], Errors: [] });
  });

  test('a list of keys', async () => {
    put('folder_test/sample.txt', 'folder_test/sample.zip', 'folder_test/other.txt');
    const { settled } = run({
      method: 'delete',
      remote_path: ['folder_test/sample.txt', 'folder_test/sample.zip']
    });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(remaining(), ['folder_test/other.txt']);
  });

  test('a pattern deletes the files of its folder that match, and nothing else', async () => {
    // (3.x listed every key that started by "folder_test" and tested the pattern on the whole key: it also
    // deleted the .txt files of folder_test/sub/ and of folder_test_backup/)
    put(
      'folder_test/a.txt',
      'folder_test/b.txt',
      'folder_test/c.zip',
      'folder_test/sub/d.txt',
      'folder_test_backup/e.txt',
      'f.txt'
    );
    const { settled, process } = run({ method: 'delete', remote_path: 'folder_test/*.txt' });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(remaining(), ['f.txt', 'folder_test/c.zip', 'folder_test/sub/d.txt', 'folder_test_backup/e.txt']);
    assert.deepEqual(JSON.parse(process.data_output).Deleted, [
      { Key: 'folder_test/a.txt' },
      { Key: 'folder_test/b.txt' }
    ]);
  });

  test('a pattern that does not start with *', async () => {
    // (3.x tested "report-*.txt" on "folder_test/report-1.txt": nothing matched)
    put('folder_test/report-1.txt', 'folder_test/report-2.txt', 'folder_test/summary-1.txt');
    const { settled } = run({ method: 'delete', remote_path: 'folder_test/report-*.txt' });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(remaining(), ['folder_test/summary-1.txt']);
  });

  test('a pattern at the root of the bucket', async () => {
    // (3.x listed the keys that started by ".", the folder of "*.txt": none)
    put('a.txt', 'b.zip', 'folder/c.txt');
    const { settled } = run({ method: 'delete', remote_path: '*.txt' });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(remaining(), ['b.zip', 'folder/c.txt']);
  });

  test('only * is a wildcard: the rest of the pattern is itself, as in 3.x', async () => {
    put('f/file(1).txt', 'f/file(1)b.txt', 'f/file1.txt', 'f/[x]-1.txt', 'f/x-1.txt', 'f/a?.txt', 'f/ab.txt');
    const { settled } = run({ method: 'delete', remote_path: 'f/file(1)*.txt' });
    assert.equal(await settled, 'resolved');
    assert.deepEqual(remaining(), ['f/[x]-1.txt', 'f/a?.txt', 'f/ab.txt', 'f/file1.txt', 'f/x-1.txt']);
    const second = run({ method: 'delete', remote_path: 'f/[x]-*.txt' });
    assert.equal(await second.settled, 'resolved');
    const third = run({ method: 'delete', remote_path: 'f/a?*' });
    assert.equal(await third.settled, 'resolved');
    assert.deepEqual(remaining(), ['f/ab.txt', 'f/file1.txt', 'f/x-1.txt']);
  });

  test('a pattern with more files than a page of the list and than a request to delete', async () => {
    // (3.x read only the first page of the list, and sent every key in one request: S3 takes up to 1000)
    s3.maxKeys = 400;
    const keys = Array.from({ length: 1500 }, (_, i) => `many/file-${String(i).padStart(4, '0')}.log`);
    put(...keys, 'many/keep.txt');
    const { settled, process } = run({ method: 'delete', remote_path: 'many/*.log' });
    assert.equal(await settled, 'resolved', process.err_output);
    assert.deepEqual(remaining(), ['many/keep.txt']);
    assert.equal(JSON.parse(process.data_output).Deleted.length, 1500);
    assert.equal(s3.requests.filter(r => r.query.has('delete')).length, 2);
  });

  test('a pattern that matches nothing ends well, without data', async () => {
    put('folder_test/a.zip');
    const { settled, process } = run({ method: 'delete', remote_path: 'folder_test/*.txt' });
    assert.equal(await settled, 'resolved');
    assert.equal(process.data_output, '');
    assert.deepEqual(remaining(), ['folder_test/a.zip']);
  });

  test('a pattern in the folder is not accepted', async () => {
    put('a/b.txt');
    const { settled, process } = run({ method: 'delete', remote_path: 'a*/b.txt' });
    assert.equal(await settled, 'rejected');
    assert.equal(process.err_output, 'Glob only applicable to filenames.');
    assert.deepEqual(remaining(), ['a/b.txt']);
  });

  test('files that S3 does not delete fail the process', async () => {
    // (3.x ended well: S3 answers 200 and says, inside, which keys it could not delete)
    put('folder_test/a.txt', 'folder_test/b.txt');
    s3.denied.add('folder_test/b.txt');
    const { settled, process } = run({ method: 'delete', remote_path: 'folder_test/*.txt' });
    assert.equal(await settled, 'rejected');
    assert.equal(
      process.err_output,
      'S3 delete Error: 1 of 2 files could not be deleted: folder_test/b.txt (AccessDenied: Access Denied)'
    );
    assert.deepEqual(remaining(), ['folder_test/b.txt']);
  });
});

describe('config and errors', () => {
  test('without a bucket the process fails', async () => {
    const { settled, process } = run({ method: 'upload' }, {}, { ...config(), bucket: undefined });
    assert.equal(await settled, 'rejected');
    assert.equal(process.err_output, 'S3 bucket is not defined.');
    assert.equal(s3.requests.length, 0);
  });

  test('the bucket of the process wins over the one of the config', async () => {
    s3.bucket('other-bucket').set('x.txt', Buffer.from('x'));
    const { settled } = run({ method: 'delete', remote_path: 'x.txt', bucket: 'other-bucket' });
    assert.equal(await settled, 'resolved');
    assert.equal(s3.bucket('other-bucket').size, 0);
  });

  test('a method that does not exist fails the process', async () => {
    const { settled, process } = run({ method: 'move' });
    assert.equal(await settled, 'rejected');
    assert.equal(process.err_output, 'S3 method not accepted: move');
  });

  test('a bucket that does not exist fails the process', async () => {
    const { settled, process } = run({ method: 'delete', remote_path: 'a.txt', bucket: 'nope' });
    assert.equal(await settled, 'rejected');
    assert.match(process.err_output, /^S3 delete Error: NoSuchBucket/);
  });

  test('the keys and the region of the config sign the requests', async () => {
    put('a.txt');
    const { settled } = run({ method: 'delete', remote_path: 'a.txt' });
    assert.equal(await settled, 'resolved');
    assert.match(String(s3.requests[0].headers.authorization), /Credential=CONFIGKEY\/\d{8}\/eu-west-1\/s3\//);
  });

  test('without keys in the config, the ones of the environment are used', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'ENVKEY';
    process.env.AWS_SECRET_ACCESS_KEY = 'env-secret';
    put('a.txt');
    const { settled } = run(
      { method: 'delete', remote_path: 'a.txt' },
      {},
      { ...config(), accessKeyId: undefined, secretAccessKey: undefined }
    );
    assert.equal(await settled, 'resolved');
    assert.match(String(s3.requests[0].headers.authorization), /Credential=ENVKEY\//);
  });

  test('forcePathStyle can be given as a text', () => {
    const { executor } = run({ method: 'none' });
    for (const [value, expected] of [
      [true, true],
      ['true', true],
      [false, false],
      ['false', false]
    ]) {
      const client = executor.createClient({ ...config(), forcePathStyle: value as boolean | string });
      assert.equal(client.config.forcePathStyle, expected);
      client.destroy();
    }
  });
});

describe('retries', () => {
  test('a retry runs the method again, and can end well', async () => {
    s3.failNext = 1;
    const { settled, state, process } = run(
      { method: 'upload', local_file: localFile('up.txt', 'retried'), remote_file: 'up.txt' },
      { retries: 2, retry_delay: '20ms' } as Partial<ExecutorProcess>
    );
    assert.equal(await settled, 'resolved');
    assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
    assert.equal(process.retries_count, 1);
    assert.equal(s3.bucket('my-bucket').get('up.txt')?.toString(), 'retried');
  });

  test('when every attempt fails, the process fails after the last one', async () => {
    s3.failNext = 100;
    const { settled, state, process } = run({ method: 'download', remote_file: 'a.txt', local_file: localFile('a') }, {
      retries: 2,
      retry_delay: '20ms'
    } as Partial<ExecutorProcess>);
    assert.equal(await settled, 'rejected');
    assert.deepEqual(state, { ended: 0, errored: 3, retried: 2 });
    assert.match(process.err_output, /^S3 download file Error: AccessDenied/);
  });
});

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

describe('kill', () => {
  // A timeout with action "error" and a retry: the download of the killed attempt must not end the retry, nor
  // write the file that the retry is writing.
  test('a killed download is aborted, and does not end the retry', async () => {
    s3.bucket('my-bucket').set('big.bin', Buffer.alloc(4000, 'a'));
    // The first attempt would end in the middle of the retry:
    s3.slowObjects = [250, 400];
    const file = localFile('big.bin');
    const { executor, state, settled } = run(
      { method: 'download', remote_file: 'big.bin', local_file: file },
      { retries: 1, retry_delay: '150ms' }
    );
    await sleep(80);
    await executor.killMain('timeout', { end: 'error' });
    await sleep(40);
    // (nothing of the killed attempt is left)
    assert.equal(fs.existsSync(file), false);
    assert.equal(await settled, 'resolved');
    await sleep(100);
    assert.deepEqual(state, { ended: 1, errored: 1, retried: 1 });
    assert.equal(fs.readFileSync(file).length, 4000);
  });

  // The PutObject of a small file (one request) had no abort signal: the kill cut its connection, the SDK took
  // that as an error of the network and sent it again, and the object was uploaded after the process was killed.
  test('a killed upload is not uploaded: the request in flight is cut and not sent again', async () => {
    const file = localFile('up.txt', 'content');
    s3.delays = [300];
    const { executor, state, settled } = run({ method: 'upload', local_file: file, remote_file: 'up.txt' });
    await sleep(150);
    // (the PutObject is with S3, which has not answered yet)
    assert.equal(s3.received, 1);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await settled, 'rejected');
    await sleep(500);
    assert.equal(s3.bucket('my-bucket').has('up.txt'), false);
    assert.equal(s3.received, 1);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });

  test('a killed multipart upload is not completed, and its parts are removed from S3', async () => {
    // (more than the 5 MB of a part: two parts)
    const file = localFile('big.bin', Buffer.alloc(6 * 1024 * 1024, 'a'));
    s3.delays = [0, 300, 300];
    const { executor, state, settled } = run({ method: 'upload', local_file: file, remote_file: 'big.bin' });
    // (the upload is created and its parts are with S3, which has not answered them yet)
    for (let i = 0; i < 100 && s3.received < 3; i++) await sleep(20);
    assert.equal(s3.received, 3);
    await executor.killMain('timeout', { end: 'error' });
    assert.equal(await settled, 'rejected');
    await sleep(600);
    assert.equal(s3.bucket('my-bucket').has('big.bin'), false);
    const multipart = s3.requests.filter(r => r.query.has('uploadId')).map(r => r.method);
    assert.deepEqual(multipart, ['DELETE']);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });
});

describe('downloads that are cut', () => {
  test('no partial file is left', async () => {
    s3.bucket('my-bucket').set('cut.bin', Buffer.alloc(4000, 'a'));
    s3.slowObjects = ['cut'];
    const file = localFile('cut.bin');
    const { state, settled } = run({ method: 'download', remote_file: 'cut.bin', local_file: file });
    assert.equal(await settled, 'rejected');
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(state, { ended: 0, errored: 1, retried: 0 });
  });
});

describe('schema', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'schema.json'), 'utf8'));

  // The config of the README for MinIO has no apiVersion, and a role of AWS has no keys: Runnerty refused both.
  test('only id and type are required in the config', () => {
    assert.deepEqual(schema.definitions.config.required, ['id', 'type']);
  });
});
