// CLI adapter for providers without dynamic MCP support. No credentials in argv.
import net from 'node:net';
import { validateDelegateEffort, validateDelegateModel } from '../src/agents/agents.mjs';
const { AGY_FILE_SOCKET: socket, AGY_FILE_TOKEN: token } = process.env;
if (!socket || !token || process.env.AGY_AGENT_BRIDGE_DEPTH === '1') throw Error('No active task');
let input = '';
for await (const chunk of process.stdin.setEncoding('utf8')) {
  input += chunk;
  if (input.length > 210000) throw Error('Input too long');
}
const orchestra = JSON.parse(input);
if (input.length > 16000 && !['publish_post', 'commit'].includes(orchestra.action)) throw Error('Input too long');
if (Object.hasOwn(orchestra,'approval') && (!['send','delegate'].includes(orchestra.action) ||
    typeof orchestra.approval !== 'string' || !orchestra.approval.trim() || orchestra.approval.length > 240)) throw Error('Invalid approval');
if (Object.hasOwn(orchestra,'scope') && (!['send','delegate'].includes(orchestra.action) || !['logs','db-copy','backups'].includes(orchestra.scope))) throw Error('Invalid scope');
if (Object.hasOwn(orchestra,'effort')) {
  if (orchestra.action !== 'delegate') throw Error('effort requires delegate');
  validateDelegateEffort(orchestra.agent,orchestra.effort);
}
if (Object.hasOwn(orchestra,'newSession') && (orchestra.action !== 'send' || typeof orchestra.newSession !== 'boolean')) throw Error('newSession requires send and a boolean');
if (Object.hasOwn(orchestra,'model')) {
  if (orchestra.action !== 'delegate') throw Error('model requires delegate');
  validateDelegateModel(orchestra.model);
}
if (orchestra.action === 'publish_post' && (!orchestra.text?.trim() ||
    Object.keys(orchestra).some(k=>!['action','mode','text','channel','photo','format'].includes(k)))) throw Error('Expected publish_post with Rich text, mode?, channel?, photo?, format?');
const filesCall = orchestra.action === 'send_files';
if (filesCall && (!Array.isArray(orchestra.files) || Object.keys(orchestra).some(k => !['action', 'files'].includes(k)))) throw Error('Expected send_files with files.');
const commitCall = orchestra.action === 'commit';
if (commitCall && (typeof orchestra.message !== 'string' || !Array.isArray(orchestra.files) || Object.keys(orchestra).some(k => !['action', 'message', 'files'].includes(k)))) throw Error('Expected commit with message and files.');
const nonce = process.argv[2];
const request = JSON.stringify({ token:nonce ? `${token}.${nonce}` : token, ...(filesCall ? { files: orchestra.files } : commitCall ? { commit: { message: orchestra.message, files: orchestra.files } } : { orchestra }) });
const conn = net.createConnection(socket, () => conn.end(request));
conn.setTimeout(filesCall ? 625_000 : commitCall ? 300_000 : 15_000, () => conn.destroy(new Error('Timeout')));
let output = '';
for await (const chunk of conn.setEncoding('utf8')) output += chunk;
const result = JSON.parse(output);
console.log(JSON.stringify(result));
if (!result.ok || (filesCall && result.status !== 'delivered')) process.exitCode = 1;
