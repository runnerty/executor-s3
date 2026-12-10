<p align="center">
  <a href="http://runnerty.io">
    <img height="257" src="https://runnerty.io/assets/header/logo-stroked.png">
  </a>
  <p align="center">Smart Processes Management</p>
</p>

[![NPM version][npm-image]][npm-url] [![Downloads][downloads-image]][npm-url]
<a href="#badge">
<img alt="code style: prettier" src="https://img.shields.io/badge/code_style-prettier-ff69b4.svg">
</a>

# S3 executor for [Runnerty]:

### Installation:

Through NPM. While Runnerty 4 is a prerelease, the version of the module for it is published with the tag `next`:

```bash
npm i @runnerty/executor-s3@next
```

You can also add modules to your project with the CLI of [runnerty] 4:

```bash
npx runnerty@next add @runnerty/executor-s3@next
```

This command installs the module in your project, adds example configuration in your [config.json] and creates an example plan of use.

If you have installed [runnerty] globally (`npm i -g runnerty@next`) you can include the module with this command:

```bash
runnerty add @runnerty/executor-s3@next
```

### Configuration sample:

Add in [config.json]:

```json
{
  "id": "s3_default",
  "type": "@runnerty-executor-s3",
  "apiVersion": "2006-03-01",
  "accessKeyId": "ABC123",
  "secretAccessKey": "ABC123",
  "region": "eu-west-1",
  "bucket": "my-bucket"
}
```

For a service compatible with S3 (MinIO, Ceph...), add its URL in `endpoint`, and `"forcePathStyle": true` if it wants the bucket in the path of the URL:

```json
{
  "id": "s3_minio",
  "type": "@runnerty-executor-s3",
  "accessKeyId": "ABC123",
  "secretAccessKey": "ABC123",
  "region": "us-east-1",
  "bucket": "my-bucket",
  "endpoint": "http://localhost:9000",
  "forcePathStyle": true
}
```

### Plan samples:

Add in [plan.json]:

- Upload

```json
{
  "id": "s3_default",
  "method": "upload",
  "local_file": "/tmp/test.txt",
  "remote_file": "dir_one/dir_two/test_up.txt"
}
```

The type of the object is the one of the extension of `remote_file` (`text/csv` for `.csv`), or of `local_file`, unless the process gives `ContentType`. `CacheControl` is sent too when it is given.

- Upload a folder

```json
{
  "id": "s3_default",
  "method": "upload",
  "local_path": "/var/www/site/dist",
  "remote_path": "portal/",
  "exclude": ["*.map"],
  "CacheControl": "max-age=180",
  "rules": [{ "match": "fonts/*.woff2", "CacheControl": "max-age=31536000" }],
  "concurrency": 64
}
```

With `local_path`, `upload` uploads the files of a folder and of its subfolders, and only the ones that are not in S3 as they are:

- **The key** of a file is `remote_path` followed by its path from the folder: `portal/fonts/body.woff2`. Without `remote_path`, the files go to the root of the bucket. `/portal`, `portal` and `./portal/` are the same prefix.
- **Only what changed is uploaded** (`compare`, `checksum` by default). Before a file, the executor asks S3 for its object (a `HEAD` for each file: the bucket is not listed, however big it is). An object with the same size and the same MD5 is not uploaded again: its ETag, when it was uploaded whole, or the `md5chksum` that this executor and `rclone` keep in its metadata when it was uploaded in parts. A retry, or the next upload of a folder that changes in part, sends only what changed. `"compare": "size"` takes a file of the same size as the same one (`rclone --size-only`). `"compare": "none"` uploads everything, as `aws s3 cp --recursive`.
- **A file that is not uploaded keeps what it has in S3**: a new `CacheControl`, `ContentType`, `acl` or rule alone does not change the files that are already there. Upload them once with `"compare": "none"`.
- **A file that changes while it is uploaded fails** (its size, its time of change or its inode are not the ones of when it was read): what S3 got may be neither the old file nor the new one. With `compare` by checksum, the object is removed, so that its MD5 does not say that it is the file.
- **`include` and `exclude`**: a pattern or a list. Without `include`, every file; a file that matches `exclude` is left out, although it matches `include`. A pattern without `/` is of the name of the file, in any folder (`*.xml`, `google-news.xml`); with `/`, of its path from the folder (`fonts/*.woff2` is the `fonts` folder of `local_path`, not one inside another folder; `assets/**` is everything in `assets`). `*` is any text of a name (not a `/`), `?` one character, `**` any number of folders, and `{*.css,*.js}` any of its options.
- **The type of each file** is the one of its extension, from the table of [`mime-types`](https://www.npmjs.com/package/mime-types): `text/html; charset=utf-8`, `application/xml`, `font/woff2`... An unknown extension gets the default of S3. `aws s3 cp` and `rclone` also send the type of the extension, from tables of their own that do not always say the same (`text/xml` for `.xml`, `text/html` without `charset`). `ContentType` in the process, or in the config of the executor, gives one type to every file.
- **`rules`**: the headers of the files that match a pattern, `{ "match": pattern or list, "ContentType", "CacheControl" }`. The first rule that matches a file gives its headers; what it does not give is the one of the process. One upload can give the fonts a cache of a year and the pages one of three minutes.
- **`concurrency`**: files at a time, 32 by default, up to 256 (`--transfers` and `--checkers` of `rclone`). A big file is uploaded in parts of 5 MB, one at a time: the memory of the parts is about 5 MB for each file at a time (160 MB with 32 big files, 640 MB with 128). `acl` is the one of every file.
- **A file that fails does not stop the others.** At the end the process fails, with the number of files that failed and the first ten of them with their reason, and with its values (`PROCESS_EXEC_UPLOADED`...) for `on_fail`. With `retries`, the retry only sends what is still missing. A failure that is of every file stops at once: the bucket does not exist, the keys are not valid. Ten failures in a row (none uploaded nor skipped between them) stop it too, with the files that were not tried.
- **The result**: `PROCESS_EXEC_FILES` (the files of the folder that `include` and `exclude` leave), `PROCESS_EXEC_UPLOADED`, `PROCESS_EXEC_SKIPPED` (already in S3 as they are) and `PROCESS_EXEC_BYTES` (of the files uploaded), also in the data of the process (`PROCESS_EXEC_DATA_OUTPUT`, with `bucket` and `prefix`). To require at least one file: `"expect": { "@GV(PROCESS_EXEC_FILES)": { "$gte": 1 } }`.
- What it does not do: remove from S3 what is no longer in the folder (`rclone sync`), follow a link to a folder (a link to a file is uploaded; a link that leads nowhere, and a file that is not a regular one, are left out), or create empty folders.

From `rclone` and `aws s3 cp`, what is similar:

| `rclone copy DIR :s3:BUCKET/PREFIX` / `aws s3 cp DIR s3://BUCKET/PREFIX --recursive` | `executor-s3`                                          |
| :----------------------------------------------------------------------------------- | :----------------------------------------------------- |
| `--checksum --no-traverse`                                                           | what it does by default                                |
| `--size-only`                                                                        | `"compare": "size"`                                    |
| `aws s3 cp --recursive` (everything, always)                                         | `"compare": "none"`                                    |
| `--transfers 128 --checkers 128`                                                     | `"concurrency": 128`                                   |
| `--header "Cache-Control: max-age=180"`, `--cache-control max-age=180`               | `"CacheControl": "max-age=180"`                        |
| `--include` and `--exclude`                                                          | `include` and `exclude`                                |
| a second upload with `--include "fonts/*.woff2" --header ...`                        | `rules`, in the same upload                            |
| `aws s3 cp --exclude '*' --include '*.xml' --exclude 'google-news.xml'`              | `"include": ["*.xml"], "exclude": ["google-news.xml"]` |

The patterns are not read the same way:

- In `rclone`, a pattern with `/` is of the end of the path (`fonts/*.woff2` is also `x/fonts/a.woff2`) unless it starts with `/`, and `dir/` is a folder. Here a pattern with `/` is of the path from `local_path`: write `**/fonts/*.woff2` for any `fonts` folder, and `node_modules/**` for a folder.
- In `aws s3 cp`, `*` is also a `/` (`--exclude 'fonts/*'` is all of `fonts`), a pattern is of the whole path (`google-news.xml` only at the root), and the last filter that matches decides. Here `*` is not a `/`, a pattern without `/` is of the name in any folder, and `exclude` always wins.

- Download

```json
{
  "id": "s3_default",
  "method": "download",
  "remote_file": "test.txt",
  "local_file": "/tmp/test_down.txt"
}
```

The object is written to a temporary file next to `local_file` (`<local_file>.<random>.tmp`), which takes its place when the download is complete, with the permissions, owner and group of the file it replaces (a file of another user, whom Runnerty cannot give a file to, or a file with other names, hard links, is written over instead when the download is complete, which keeps them, and every name of the file gets the new content). Writing over a file is not whole or nothing: it starts only when the file system has the space the file needs to grow (if not, the process fails with `ENOSPC` and the file is left as it was), and when it fails or the process ends in the middle, the file is left with the start of the new content and, after it, the rest of the old one (it is not emptied first, nor cut to its new size until the copy ends: it is as long as the old file at least, and it can look complete), and the complete file is left in the temporary file, which the error names. A kill does not stop a copy that has started: the process ends when the copy has ended, with the file complete, or with the error of the copy, which names the temporary file, in the error of the kill. When the executor runs isolated (`general.executorIsolation`), Runnerty waits for that only as long as its `cancelGrace` (2 s by default) and then kills the process of the executor: a copy that lasts longer is stopped in the middle, which leaves the file like that (part new, part old), and the process ends with `EXECUTOR_OUTCOME_UNKNOWN`, an error that names no file. Then the warning that the kill writes in the log when it starts to wait (`... is being written: if it does not end, the complete file is <file>.<random>.tmp`) names it; raise `executorIsolation.cancelGrace` for files that take long to copy. A download that fails or is cut in the middle, a file that cannot be written, or a kill, remove the temporary file and leave the file that was there (the last good download) as it was. The object is written in place when the path is not a regular file (a pipe, a device, `/dev/stdout`, a link that points to nothing) or the temporary file cannot be created (a folder that cannot be written, with a file that can): then a download that does not end well removes only a file that it created, and leaves one that was there.

- Delete

```json
{
  "id": "s3_default",
  "method": "delete",
  "remote_path": "folder_test/foo.txt"
}
```

- Delete array of files

```json
{
  "id": "s3_default",
  "method": "delete",
  "remote_path": ["folder_test/sample.txt", "folder_test/sample.zip"]
}
```

- Delete glob pattern

```json
{
  "id": "s3_default",
  "method": "delete",
  "remote_path": "folder_test/*.txt"
}
```

The pattern deletes the files of its folder whose name matches it (not the ones of its subfolders). `*` is any text in a name; the other characters are themselves.

The example plan that `runnerty add` creates (`plan_executor-s3_sample.json`) only deletes what it uploads: its chain uploads `./s3_sample.txt` to `runnerty_s3_sample/s3_sample.txt`, downloads it and deletes that key, in the bucket of the `s3_default` of your [config.json].

[runnerty]: http://www.runnerty.io
[downloads-image]: https://img.shields.io/npm/dm/@runnerty/executor-s3.svg
[npm-url]: https://www.npmjs.com/package/@runnerty/executor-s3
[npm-image]: https://img.shields.io/npm/v/@runnerty/executor-s3.svg
[david-badge]: https://david-dm.org/runnerty/executor-s3.svg
[david-badge-url]: https://david-dm.org/runnerty/executor-s3
[config.json]: http://docs.runnerty.io/config/
[plan.json]: http://docs.runnerty.io/plan/
