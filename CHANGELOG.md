# @runnerty/executor-s3 changelog

## 4.0.0 (unreleased)

Version for Runnerty 4.

- **Node.js 24.15.0 or later** (`^24.15.0 || >=26.0.0`), as Runnerty 4: the package declares it in `engines`, so npm warns when it is installed on an older Node.
- **`@runnerty/module-core` 4** (interpreter 4).
- **Written in TypeScript.** The package is compiled to CommonJS (`dist/`) and published with its declarations. It needs Runnerty 4, which loads a module by the `main` of its package.
- **AWS SDK v3.** `aws-sdk` v2 (no longer supported by AWS) is replaced by `@aws-sdk/client-s3` and `@aws-sdk/lib-storage` (uploads, in parts when the file is big). The config of 3.x keeps working as it is: `accessKeyId`, `secretAccessKey` and `region` are used as before, and requests to a bucket of another region still go to its region. Checksums are sent only where S3 asks for them, as with v2, so services compatible with S3 that do not take the new ones keep working. `apiVersion` is accepted and not used (v3 has a single version of the API).
- **`endpoint` and `forcePathStyle`** (new, optional, in the config of the executor): the URL of a service compatible with S3 (MinIO, Ceph...) and buckets in the path of the URL instead of in the host. 3.x did not pass them to the SDK.
- **Upload of a folder** (`local_path`, new). `upload` with `local_path` uploads the files of a folder and of its subfolders under the prefix of `remote_path`, and only the ones that are not in S3 as they are, as `rclone copy --checksum --no-traverse` does: a `HEAD` for each file (the bucket is not listed) and its MD5 against the ETag of the object, or against the `md5chksum` of its metadata, which this executor and `rclone` keep for the files uploaded in parts. `compare: "size"` compares only the size and `"none"` uploads everything. With `include` and `exclude` (patterns of names or of paths, with `*`, `?`, `**` and `{a,b}`), `CacheControl`, `ContentType`, `acl`, `rules` (the headers of the files that match a pattern, in the same upload) and `concurrency` (32 by default, up to 256; one part of 5 MB at a time for each file). A file that fails does not stop the others: the process fails at the end with them, and a retry sends only what is missing. A failure of every file (no bucket, keys that are not valid) or ten in a row stop it. A file that changes while it is uploaded fails, and its object is not left with an MD5 that is not its one. The result is in `PROCESS_EXEC_FILES`, `PROCESS_EXEC_UPLOADED`, `PROCESS_EXEC_SKIPPED` and `PROCESS_EXEC_BYTES`. It replaces the `rclone copy` and `aws s3 cp --recursive` of a shell process, without those tools in the machine and without a value from outside the plan written in a command.
- **The type of an uploaded file is the one of its extension** (`text/html; charset=utf-8`, `application/xml`, `font/woff2`...), unless the process gives `ContentType`: for one file, the extension of `remote_file`, or of `local_file`. 3.x sent no type, and S3 served every file as `binary/octet-stream` (a sitemap that search engines do not read as XML). See the breaking changes. `CacheControl` is sent too.
- Dependencies: `aws-sdk` 2.1160 → `@aws-sdk/client-s3` 3.1185 and `@aws-sdk/lib-storage` 3.1185; `mime-types` 3 (new, for the type of each file). `is-glob` and `glob-to-regexp` are no longer used: the executor reads the patterns of `delete` itself, with the same meaning (see below).
- Tests (`npm test`), against a server in the test that answers as S3: the three methods, patterns, errors and retries.

### Breaking changes

- **An uploaded file has the type of its extension** (see above). A browser shows an `.html`, a `.json` or a `.csv` that it used to download. To keep the type of 3.x, give `"ContentType": "binary/octet-stream"`.

- **A pattern of `delete` (`folder/*.txt`) deletes only the files of its folder.** In 3.x it also deleted the files of its subfolders that matched (`folder/sub/x.txt`), and the ones of every folder whose name started the same (`folder_backup/x.txt`). To delete the files of a subfolder, write its own pattern (`folder/sub/*.txt`). As in 3.x, `*` is any text in a name and the other characters are themselves (`?`, `[...]` or `{a,b}` are not wildcards), and a pattern in the folder (`fold*/x.txt`) is not accepted.
- **`delete` fails when S3 does not delete some of the files** (for example, without permission for them), with the keys and the reason in the error. 3.x ended well, as S3 answers the request well and says inside which keys it could not delete.
- Without `accessKeyId` and `secretAccessKey`, the SDK v3 looks for the credentials and the region where AWS says, and that is not the same as v2: it also reads `~/.aws/config` (v2 only with `AWS_SDK_LOAD_CONFIG`), and `AWS_ENDPOINT_URL` / `AWS_ENDPOINT_URL_S3`. With the keys and the region in the config, as its schema asks, nothing changes.

### Bug fixes

- **A killed process stops its transfer.** Killed by its timeout or by a stop of its chain, the upload, the download or the deletion went on. With `retries`, the killed attempt ended the retry that had started (the process ended twice) while both wrote the same local file. The requests are aborted now.
- **A killed upload is not uploaded after the kill.** The upload of a small file (one request) was not aborted: the kill cut its connection, the SDK took that as an error of the network and sent it again, and the file was in the bucket after the process had ended as killed (with `timeout` and `retries`, the killed attempt and the retry both uploaded it). The parts of a big file that were on their way were sent again in the same way, before the upload was cancelled. Now nothing is sent, nor sent again, after the kill, except the request that cancels a multipart upload, which removes its parts from S3.
- **A download that is cut or killed leaves no file**: the part that had arrived stayed there, and could be taken as the whole file.
- **The config only requires `id` and `type`.** The schema asked for `apiVersion`, `accessKeyId`, `secretAccessKey` and `region`, so Runnerty refused a config without keys (a role of AWS, the credentials of the environment) and the one of the README for a service compatible with S3.
- **A pattern of `delete` that does not start with `*`** (`folder/report-*.txt`) **deletes the files that match.** 3.x tested it on the whole key (`folder/report-1.txt`) and nothing matched.
- **A pattern at the root of the bucket** (`*.txt`) **works.** 3.x listed the keys that started by `.`.
- **A pattern that matches more than 1000 files deletes all of them.** 3.x read only the first page of the list, and sent every key in one request, while S3 takes up to 1000.
- **`acl`, as the schema says it, is sent with the upload.** 3.x read only `ACL` (which is still read).
- **A `download` of an object that does not exist no longer leaves an empty local file.** 3.x created the file before asking for the object.
- **`download` writes to a temporary file renamed when it is complete**: a download that fails, is cut or is killed leaves the last good `local_file` as it was.
