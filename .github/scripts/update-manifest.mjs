import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

const [tag, installer, signatureFile, output] = process.argv.slice(2);
const repository = process.env.GITHUB_REPOSITORY;
if (!/^Maks45-ui\/Flow$/.test(repository ?? '')) throw new Error('Unexpected release repository');
if (!/^v\d+\.\d+\.\d+$/.test(tag ?? '')) throw new Error('Invalid release version');
const version = JSON.parse(readFileSync('package.json', 'utf8')).version;
if (tag !== 'v' + version) throw new Error('Release version mismatch');
const signature = readFileSync(signatureFile, 'utf8').trim();
if (!signature) throw new Error('Missing updater signature');
const name = basename(installer);
if (!name.endsWith('.exe')) throw new Error('Expected Windows installer');
const url = 'https://github.com/' + repository + '/releases/download/' + tag + '/' + encodeURIComponent(name);
writeFileSync(output, JSON.stringify({version, pub_date: new Date().toISOString(), platforms: {'windows-x86_64': {url, signature}}}, null, 2) + '\n');
