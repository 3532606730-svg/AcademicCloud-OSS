// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';

if (process.argv.length !== 3) throw new Error('Usage: node scripts/verify-source-supplements.mjs <directory>');
const files = [
  ['AcademicCloud-0.5.2-citeproc-2.4.63-source.zip', 'dcea1283698766147acb06834183770c8ab37a3559f6ad7a5a57a51959258171'],
  ['AcademicCloud-0.5.2-Windows-native-sources.zip', '710773a1472ff951e77c977f46e1678e96987be441bc4246e7a94fa910a3db13'],
  ['LibreOffice-26.2.4.2-source-guide.zip', 'b7bda9efdd745c61255782c47d11eee221461604d0250957a6040f8bb389c930'],
];
for (const [name, expected] of files) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(join(process.argv[2], name))) hash.update(chunk);
  if (hash.digest('hex') !== expected) throw new Error('SHA-256 mismatch for ' + name);
  console.log('OK', expected, name);
}
