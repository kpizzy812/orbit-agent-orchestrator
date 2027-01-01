#!/usr/bin/env node
import { APP_ROOT, WEB_DIR } from '../paths.mjs';
import { AUTO_TOPIC_BRANCH, applyEnvAliases, bridgeServerName } from '../brand.mjs';
import { loadEnv, validOwner, validToken } from '../config.mjs';
import { LOCALES, t, data as langData, localeFromTelegram, setDefaultLocale, withLocale } from '../i18n.mjs';
import fs from 'node:fs';
import { readiness, readinessText } from './readiness.mjs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { formatMarkdownToHtml, quoteVoiceLead, voiceTranscriptPrefix } from './telegram-format.mjs';
import { createCopyStore, COPY_CODE_LIMIT } from './reply-copy.mjs';
import { preparePost, approvedPost, richForm } from './telegram-post.mjs';
import { artifactReceipt, artifactScope, artifactTracker, deliverArtifacts, readArtifact, restrictArtifactScope } from './agent-artifacts.mjs';
import { appendDelegationProjectContext } from './project-config.mjs';
import { createAudioTranscriber } from '../voice/audio-transcript.mjs';
import { createStateStore } from './state-store.mjs';
import { ghRunCwd, ghRunArgs, watchBackoff } from './deploy-watch.mjs';
import { createVoiceStream } from '../voice/voice-stream.mjs';
import { validFishVoiceId, createFishTts, shortcutSpeech } from '../voice/fish-tts.mjs';
import { createListen, isListenVoice } from '../voice/listen.mjs';
import { SHORT_LIMITS, replyLimit, runOnce, shortenReply } from './short-reply.mjs';
import { signVoicePost } from '../voice/voice-approval.mjs';
import { createJarvis } from '../voice/jarvis.mjs';
import { createShortcutTts } from '../voice/jarvis-tts.mjs';
import { createReplay } from '../voice/voice-replay.mjs';
import { createRtc } from '../voice/voice-rtc.mjs';
import { voiceLink } from '../voice/voice-link.mjs';
import { channelLink } from '../channel/channel-link.mjs';
import { createVoiceQueue, placeVoiceTask, ownerTurn } from '../voice/voice-queue.mjs';
import { createLedger, ledgerPath, buildRecord, classifyTask } from './usage-ledger.mjs';
import { createUsageService } from './usage-plan.mjs';
import { askCodexLimits, createCodexMeter } from './usage-codex-live.mjs';
import { outcomeLine } from './usage-outcome.mjs';
import { agyLimitsLine, askAgyUsage, createAgyMeter, otherLimitsLine } from './usage-agy.mjs';
import { outcomeRows } from '../orchestra/outcome.mjs';
import { weekSnapshot, weekText } from './usage-week.mjs';
import { LIMIT_CHANGES } from './usage-calibrate.mjs';
import { waitingDeferred } from '../orchestra/usage-defer.mjs';
import { createUsageLogins } from './usage-login.mjs';
import { readingFromLedger, usageSnapshot, usageText as usageReportText, contextLine as usageContextLine, forecastText, readCodexUsage } from './usage-report.mjs';
import { diskParts, diskWarning, fullWarning, growthLines, readHistory, sampleDisk } from '../agents/disk-watch.mjs';
import { treeCpu } from '../orchestra/server-health.mjs';
import { sortEntries, agentTitle, isCurrentUsage, createLimitWait, detectLimit, dropWaiting, forceNow, holdEntry, isLimitLine, limitContinuePrompt, limitNotice, limitRepeatable, limitStore, floorUntil, keptEntry, recordUsage as recordLimitUsage, runLimitTick, summaryText, clockText, usageFor, usageLine, waitingEntries, LIMIT_DEFAULTS } from './limit-queue.mjs';
import { accountLimitLine } from './account-limits.mjs';
import { formatOwnerReset, resolveOwnerTz, setDefaultOwnerTz } from '../quota-owner-time.mjs';
import { clearQuotaHold, continueQuota, detectQuota, formatReset, quotaAutoMessage, quotaButtons, quotaHeldUntil, quotaMessage, quotaPauses, recordQuotaHold, recordQuotaPause, runQuotaAutoResumes, scheduleQuotaAutoResume } from './quota-pause.mjs';
import { workerDrainSummary } from './restart-summary.mjs';
import { recordBoot, recordOutcome, recordResume, countWatches, restartReportParts, restartScope, safeProject } from './restart-report.mjs';
import { createVoiceAgy } from '../voice/voice-agy.mjs';
import { createVoiceBrain, voiceConfig } from '../voice/voice-brain.mjs';
import { createLive, liveConfig, liveInstructions, liveUsageLines } from '../voice/voice-live.mjs';
import { createVoiceDialog } from '../voice/voice-dialog.mjs';
import { voiceTurn, voiceTarget, voiceTiming } from '../voice/voice-turn.mjs';
import { createStt } from '../voice/voice-stt.mjs';
import { createVoiceKeyStore } from '../voice/voice-keys.mjs';
import { createVoiceSetup } from '../voice/voice-setup.mjs';
import { voiceHelpNote } from '../voice/voice-help.mjs';
import { transcribeTelegramVoice } from '../voice/voice-telegram.mjs';
import { connectOrchestra } from '../orchestra/orchestra-bot.mjs';
import { stripEvidence } from '../orchestra/result-critic.mjs';
import { createCoreMetrics } from '../orchestra/core-metrics.mjs';
import { createChannel } from '../channel/channel.mjs';
import { createContent } from '../content/content.mjs';
import { createUserbot } from '../channel/userbot.mjs';
import { CHANNEL_MODEL, CHANNEL_SCORE_MODEL } from '../channel/rewriter.mjs';
import { createChannelExecutors } from '../channel/executors.mjs';
import { cliTextFailure } from '../agents/cli-failure.mjs';
import { switchLeaderJob } from '../orchestra/leader-switch.mjs';
import { currentMandate, mandateOf } from '../orchestra/mandate.mjs';
import { ownerWord, ownText } from '../orchestra/owner-words.mjs';
import { safeHtmlBody } from './telegram-html.mjs';
import { createLeaderAccount, reseatTask, sameSeat, seatable } from '../orchestra/leader-account.mjs';
import { topicCandidates, isDeletedTopicError, parseList, parsePurgeSpec } from './topic-sync.mjs';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn, execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { applySubscription, createClaudePool, parseDisabled, parsePriority, parseReserve, parseSubscriptions } from '../agents/claude-pool.mjs';
import { parseHosts } from '../remote/hosts.mjs';
import { looksHeavy } from '../orchestra/heavy.mjs';
import { createRemoteHosts } from '../remote/remote-hosts.mjs';
import { isStaleResumeError, codexRolloutExists, freshThreadPrompt } from '../agents/stale-resume.mjs';
import { codexCodeModelOnly, createAgentRegistry, findBinary, isClaudeConfigured, prewarmModels, readAllowRules, SEARCH_PATH } from '../agents/agents.mjs';
import { prepareSandboxState, sandboxPlan } from '../toolkit/jail.mjs';
import { createVastSession, VALID_PRESETS, vastAgentEnv, vastEndpoint, vastSettingsEnv } from '../vast/vast-session.mjs';
import { createPrivacy } from '../private/privacy.mjs';
import { createCloudContract } from '../private/cloud-contract.mjs';
import { createPrivateUi, sealedNotice, vastDownNotice } from '../private/private-ui.mjs';
import { createVastKeyStore } from '../private/vast-keys.mjs';
import { createSecretInput } from '../private/secret-input.mjs';
import { createVastIdle, idleMinutes } from '../private/vast-idle.mjs';
import { createVastCoordinator } from '../vast/vast-coordinator.mjs';
import { withRetry } from './tg-retry.mjs';
import { createScheduler } from './tg-scheduler.mjs';
import { createInbox, messageLink } from './inbox.mjs';
import { createPromptDesk } from './prompt-card.mjs';
import { promptArgs } from '../agents/cli-prompts.mjs';
import { createRunEvidence } from '../agents/run-evidence.mjs';
import { createProofCards, snapshot } from './proof-card.mjs';
import { foldReply, replyFooter, unfold } from './reply-view.mjs';
import { cutByLines, splitCopyBlocks } from './copy-blocks.mjs';
import { escapeRichDollars } from './rich-dollar.mjs';
import { createLatencyMeter, metricSink, runInteraction, currentInteraction } from './ui-latency.mjs';
import { gatewayCall, handleGatewayResponse, LARGE_UPLOAD } from '../gateway/worker-transport.mjs';
import { createTmaServer } from '../miniapp/tma-server.mjs';
import { proposalText } from '../orchestra/autonomy-view.mjs';
import { approvalProvider, createChatActions, proposalProvider } from '../miniapp/chat-actions.mjs';
import { archiveSessions, isRelayTitle, LIST_LIMITS } from '../miniapp/session-list.mjs';
import { createSessionTitles, isNoiseTitle, readRequests } from '../miniapp/session-title.mjs';
import { accountLines, shiftNote, waitingTasks } from './now.mjs';
import { defaultMaxHeavy } from '../orchestra/heavy.mjs';
import { createHeavySlots } from '../remote/heavy-slots.mjs';
import { createLiveTranscript, mergeLive } from '../miniapp/live-transcript.mjs';
import { createAttachments, attachmentTask } from '../miniapp/attachments.mjs';
import { createAutoTitler, claudeTitleRunner } from '../miniapp/auto-title.mjs';
import { createUpdateChecker, readLocalVersion, updateCheckConfig, trimNotes } from './update-check.mjs';
import { createCliUpdater } from '../agents/cli-update.mjs';
import { BATCH_IDLE_MS, BATCH_MAX_MESSAGES, FILES_IDLE_MS, TEXT_HOLD_MS, isForwarded, forwardSender, buildBatchPrompt } from './forward-batch.mjs';
import { humanDuration, renderStatus, liveHeader, statusTitle, resolveModel, resolveEffort, prettyModel, aliasTarget } from './status-view.mjs';
import { worktreeList, branchName, localBranches, registeredWorktree, selectBranch, createTopicWorktree, removeTopicWorktree, headCommit, isMergedIntoDefault, worktreeIdleMs, worktreesRoot, isLinkedWorktreeDir, discardUnfinishedWorktrees, diskRoom, diskLowText, formatGb, heavyLowText } from '../agents/git-workspaces.mjs';
import { packedJournal, restoreJournal } from '../agents/journals.mjs';
import { expireArchives, folderSize, inspectWorktree, prepareWorktree, reclaimWorktree, reclaimedWorktree, restoreWorktree, scratchBudget, scratchNotice, scratchSize, sweepWorktrees, tidyWorktree, worktreeBrief, worktreeSettled } from '../agents/worktree-gc.mjs';
import { git as safeGit, strictRepoConfig } from '../agents/safe-git.mjs';
import { commitTarget, commitWork } from '../agents/agent-commit.mjs';
import { BOT_ONLY_ENV, createSecretFinder, createSecretMask, redact } from '../redact.mjs';
import {
  listExternalAgyChats,
  loadTranscript,
  appendLocalTranscript,
  renderHistoryPage,
  renderHistoryMarkdown,
} from './history.mjs';

const BOT_DIR = APP_ROOT;
applyEnvAliases(process.env);
const WORKER_MODE = process.env.AGY_WORKER_MODE === '1';
const ADMIN_MODE = WORKER_MODE && process.env.AGY_ADMIN_MODE === '1' && process.getuid?.() === 0;
const CLIENT = WORKER_MODE && !ADMIN_MODE;
if (CLIENT) process.umask(0o077);
const HOME = process.env.HOME || os.homedir();
const DATA_DIR = ADMIN_MODE ? process.env.AGY_BOT_DATA_DIR :
  WORKER_MODE ? path.join(HOME, '.local', 'share', 'agy-bot') : path.join(BOT_DIR, 'data');
const TMP_DIR = WORKER_MODE ? path.join(DATA_DIR, 'tmp') : path.join(BOT_DIR, 'tmp');
if (ADMIN_MODE && (!DATA_DIR || !path.isAbsolute(DATA_DIR) || !path.isAbsolute(process.env.AGY_ADMIN_ENV_FILE || ''))) {
  throw new Error('Admin worker requires absolute data and env paths');
}
const STATE_PATH = path.join(DATA_DIR, 'state.json');

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(TMP_DIR, { recursive: true, mode: 0o700 });

// Only the trusted root admin worker may reuse the personal bot's credentials.
const personalEnv = applyEnvAliases(ADMIN_MODE ? loadEnv(process.env.AGY_ADMIN_ENV_FILE) :
  WORKER_MODE ? {} : loadEnv(path.join(BOT_DIR, '.env')));
const ENV = { ...personalEnv, ...process.env };
// The jailed agent can rewrite a repository's .git/config: the bot's own git calls must not run commands from it.
strictRepoConfig(ENV.VAST_JAIL === '1');
// Every outgoing Telegram text passes through this: an agent that printed .env must not post its values into a chat.
const maskSecrets = createSecretMask(ENV);
const leaks = createSecretFinder(ENV);
// Pass neither the credential path nor the Core origin to spawned processes.
for (const key of ['ORBIT_CORE_METRICS_URL', 'ORBIT_CORE_METRICS_TOKEN_FILE']) delete process.env[key];
// The default SOUL locale is read from process.env when the orchestrator starts.
if (ENV.ORBIT_LANG) process.env.ORBIT_LANG = ENV.ORBIT_LANG;
// The heavy-task limit is read from process.env too; the gateway passes only a fixed list of variables to the worker.
if (ENV.ORBIT_MAX_HEAVY) process.env.ORBIT_MAX_HEAVY = ENV.ORBIT_MAX_HEAVY;
const QUOTA_TZ = resolveOwnerTz({ env: ENV });
setDefaultOwnerTz(QUOTA_TZ);
// Do not pass speech credentials to CLI processes or their tools.
delete process.env.FISH_API_KEY;

function hasCcSwitchRoute() {
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(HOME, '.claude', 'settings.json'), 'utf8'));
    const baseUrl = new URL(settings.env?.ANTHROPIC_BASE_URL);
    return ['127.0.0.1', 'localhost'].includes(baseUrl.hostname);
  } catch {
    return false;
  }
}

function hasClaudeSessionFile(convId, cwd = null) {
  const base = path.join(HOME, '.claude', 'projects');
  // Claude Code resumes only from the project folder of the current directory.
  // A journal packed after days of silence counts: it is unpacked before the session continues (unpackJournal).
  if (cwd) {
    const file = path.join(base, String(cwd).replace(/[^a-zA-Z0-9]/g, '-'), `${convId}.jsonl`);
    return fs.existsSync(file) || packedJournal(path.join(HOME, '.claude'), convId)?.target === file;
  }
  try {
    for (const entry of fs.readdirSync(base)) {
      if (fs.existsSync(path.join(base, entry, `${convId}.jsonl`))) return true;
    }
  } catch {}
  return Boolean(packedJournal(path.join(HOME, '.claude'), convId));
}

// Env passed to spawned agent CLIs. Forwards the Claude Code subscription token from .env;
// when it is set, ANTHROPIC_API_KEY is dropped so the subscription (not API billing) is used.
function worktreeRules(brief = '') {
  const root = worktreesRoot();
  const rules = t('Workspace: you are already in a prepared folder and branch (the bot chose them). Do not create a git worktree or clone the repository next to it unless the user asks directly. If isolation is really needed, use only {root}/<project>/<name>, and remove it (git worktree remove --force <path>) right after committing and pushing. Do not leave worktrees in {PROJECTS_DIR} or .claude/worktrees, and do not install dependencies in extra copies.', { root, PROJECTS_DIR });
  return brief ? `${rules} ${brief}` : rules;
}

// The proof card trusts only exit codes it can see (proof-card.mjs), so the agents are told not to hide them.
function checkRules() {
  return t('Checks: run tests, builds and linters as the last command of a call and do not cut their output with | tail, | head or | grep, so that their own exit code is visible. If the output is long, write it to a file and then read the end of the file; if a pipe is really needed, start with set -o pipefail. A hidden exit code counts as not verified.');
}

const REMOTE_RULES = 'Workspace: this session runs on another machine ({host}), in the folder {cwd} with its own copy of the branch. Your commits, new branches and uncommitted files are returned to the main server when you finish; ignored files are not. There is no GitHub login here and no access to the services, databases, logs or other projects of the main server: do not push or deploy, and say so if the task needs it. Other applications work on this machine: stay inside your folder, do not touch containers or services, and leave no process running. Do not create a git worktree.';
function remoteNotice({ kind, host, branch }) {
  if (kind === 'conflict') return t('⚠️ The result from {host} did not fit the changed folder. Nothing was overwritten: it is in the branch {branch}.', { host, branch });
  if (kind === 'skipped') return t('⚠️ These branches from {host} differ from the local ones and were not updated: {branch}', { host, branch });
  return t('⚠️ The work from {host} has not been brought back: the connection is lost. It stays on that machine and will be collected before the next task in this folder.', { host });
}

// Mount-namespace sandbox for the Vast agent: secrets and other projects are invisible to every process it starts.
function vastSandboxCommand(cwd, bin) {
  const script = path.join(BOT_DIR, 'scripts', 'vast-sandbox.sh');
  const env = { ...process.env, ...Object.fromEntries(['VAST_JAIL_ALLOW', 'VAST_JAIL_DENY', 'VAST_ENV_FILE', 'TOOLKIT_WORKDIR'].filter(key => ENV[key]).map(key => [key, ENV[key]])), HOME, BOT_DIR };
  const stateDir = prepareSandboxState(path.join(DATA_DIR, 'vast-jail'), { env, cwd });
  const plan = sandboxPlan({ cwd, env, botDir: BOT_DIR, dataDir: DATA_DIR, projectsDir: PROJECTS_DIR, worktreesDir: worktreesRoot(), inboxDir: TMP_DIR,
    stateDir, programs: [process.execPath, bin], socket: AGENT_FILE_SOCKET });
  const file = path.join(TMP_DIR, `vast-plan-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(plan), { mode: 0o600 });
  setTimeout(() => fs.rmSync(file, { force: true }), 30000).unref();
  return [script, file, '--'];
}

function agentEnv(extra = {}, agentId = '', claudeSub = null) {
  const e = { ...process.env, HOME, PROJECTS_DIR, PATH: SEARCH_PATH, LANG: 'en_US.UTF-8', AGY_WORKTREES_DIR: worktreesRoot(), ORBIT_WORKTREES_DIR: worktreesRoot(), ...extra };
  for (const key of ['CODEX_BIN','CLAUDE_BIN','AGY_BIN']) if (ENV[key]) e[key] = ENV[key];
  if (ENV.TELEGRAM_POST_CHANNEL) e.TELEGRAM_POST_CHANNEL = ENV.TELEGRAM_POST_CHANNEL;
  for (const key of Object.keys(e)) if (BOT_ONLY_ENV.test(key)) delete e[key];
  e.ORBIT_PRIVATE_DIRS_FILE = PRIVATE_DIRS_FILE;
  const codexProxyUrl = (ENV.CODEX_CLAUDE_PROXY_URL || '').trim();
  if (agentId === 'codex' && codexProxyUrl) {
    delete e.CLAUDE_CODE_OAUTH_TOKEN;
    delete e.ANTHROPIC_API_KEY;
    e.ANTHROPIC_BASE_URL = codexProxyUrl;
    e.ANTHROPIC_AUTH_TOKEN = 'PROXY_MANAGED';
    e.CLAUDE_CODE_AUTO_MODE_SERVER = '0';
    e.AGY_CODEX_BRIDGE_ENABLED = state.codexBridgeEnabled ? '1' : '0';
    return e;
  }
  const ccSwitchRoute = !codexProxyUrl && hasCcSwitchRoute();
  if (ccSwitchRoute) {
    delete e.CLAUDE_CODE_OAUTH_TOKEN;
    delete e.ANTHROPIC_API_KEY;
    delete e.ANTHROPIC_AUTH_TOKEN;
    delete e.ANTHROPIC_BASE_URL;
  } else if (ENV.CLAUDE_CODE_OAUTH_TOKEN) {
    e.CLAUDE_CODE_OAUTH_TOKEN = ENV.CLAUDE_CODE_OAUTH_TOKEN;
    delete e.ANTHROPIC_API_KEY;
  }
  if (WORKER_MODE && !ADMIN_MODE) {
    const credentials = loadEnv(path.join(DATA_DIR, 'credentials.env'));
    if (agentId === 'claude' && !ccSwitchRoute && credentials.CLAUDE_CODE_OAUTH_TOKEN) {
      e.CLAUDE_CODE_OAUTH_TOKEN = credentials.CLAUDE_CODE_OAUTH_TOKEN;
      delete e.ANTHROPIC_API_KEY;
    }
    if (agentId === 'gemini' && credentials.GEMINI_API_KEY) e.GEMINI_API_KEY = credentials.GEMINI_API_KEY;
  }
  e.AGY_CODEX_BRIDGE_ENABLED = state.codexBridgeEnabled ? '1' : '0';
  if (agentId === 'claude' && claudeSub && !ccSwitchRoute) return applySubscription(e, claudeSub);
  if (agentId !== 'vast') return e;
  // Isolation is an opt-in (VAST_JAIL=1): by default vast has the same rights as the Claude orchestrator.
  const jail = ENV.VAST_JAIL === '1';
  return { ...vastAgentEnv(e, VAST_ENDPOINT, { scrub: jail }), ...(jail ? { BOT_DIR, BOT_DATA_DIR: DATA_DIR } : {}) };
}
const BOT_TOKEN = ENV.BOT_TOKEN;
const OWNER_ID = Number(ENV.OWNER_ID);
const PROJECTS_DIR = ENV.PROJECTS_DIR || path.join(HOME, 'projects');
const DEFAULT_AGENT = ENV.DEFAULT_AGENT || 'agy';
const TRUSTED_OWNER = ADMIN_MODE || (!WORKER_MODE && process.getuid?.() === 0 && HOME === os.userInfo().homedir);
let codexBridgePromptedAt = 0;

if ((!WORKER_MODE && !validToken(BOT_TOKEN)) || !validOwner(ENV.OWNER_ID)) {
  console.error(t('Orbit: check BOT_TOKEN and OWNER_ID. First install: npm run setup. Diagnostics: npm run doctor.'));
  process.exit(1);
}

const registry = createAgentRegistry(ENV, BOT_DIR);
setTimeout(() => prewarmModels(registry).catch(() => {}), 20_000).unref(); // off the startup path
const API_BASE = `https://api.telegram.org/bot${BOT_TOKEN}`;
const BOT_ID = Number(String(BOT_TOKEN || '').split(':')[0]) || null; // a gateway worker has no token
const FILE_BASE = `https://api.telegram.org/file/bot${BOT_TOKEN}`;
const AGENT_FILE_SOCKET = path.join(DATA_DIR, 'agent-files.sock');
const agentFileRoutes = new Map();
const warmAgy = createVoiceAgy();
process.once('exit', warmAgy.shutdown);
const execFileAsync = promisify(execFile);

// exact: one attempt with an honest outcome (no second try as a file), for callers that must not send twice.
async function uploadArtifact({ chatId, threadId }, { name, bytes, photo, voice, video, document, caption, html, meta, thumb, silent, exact }) {
  caption = maskSecrets(caption);
  const about = { ...(silent ? { disable_notification: true } : {}), ...(video && meta ? { width: meta.width, height: meta.height, duration: Math.round(meta.duration), supports_streaming: true } : {}),
    ...(document ? { disable_content_type_detection: true } : {}) }; // or Telegram makes a video of an mp4 document
  const method = voice ? 'sendVoice' : video ? 'sendVideo' : photo ? 'sendPhoto' : 'sendDocument';
  const send = async (method) => {
    if (WORKER_MODE) return gatewayCall(method, { chat_id: chatId, ...threadExtra(threadId), caption, ...(html ? { parse_mode: 'HTML' } : {}), ...about, ...((video || document) && thumb ? { thumbnail: thumb.toString('base64') } : {}), filename: name, bytes: bytes.toString('base64') });
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (isTopicCtx(threadId)) form.append('message_thread_id', String(threadId));
    if (caption) form.append('caption', caption);
    if (html) form.append('parse_mode', 'HTML');
    for (const [key, value] of Object.entries(about)) form.append(key, String(value));
    if ((video || document) && thumb) form.append('thumbnail', new Blob([thumb], { type: 'image/jpeg' }), 'thumb.jpg');
    form.append(method === 'sendVoice' ? 'voice' : method === 'sendVideo' ? 'video' : photo ? 'photo' : 'document', new Blob([bytes]), name);
    const response = await fetch(`${API_BASE}/${method}`, { method: 'POST', body: form, signal: AbortSignal.timeout(bytes.length > LARGE_UPLOAD ? 180_000 : 60_000), redirect: 'error' });
    return response.json();
  };
  if (exact) return send(method);
  // A gateway that is still an older version knows no videos: the clip goes as a file.
  if (video) return send(method).catch(() => null).then(sent => (sent?.ok ? sent : send('sendDocument')));
  const result = await send(method);
  // Telegram refuses a "voice" it cannot play (or one from an account that forbids voice messages): still deliver the file.
  return voice && result?.ok === false ? send('sendDocument') : result;
}

// One Telegram voice message (ogg/opus). Goes through the rate scheduler like every other call.
async function tgSendVoice(chatId, threadId, bytes, { seconds, replyTo, caption } = {}) {
  caption = maskSecrets(caption);
  const exec = async () => {
    const reply = replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {};
    if (WORKER_MODE) {
      return gatewayCall('sendVoice', { chat_id: chatId, ...threadExtra(threadId), ...reply, filename: 'voice.ogg', duration: seconds,
        ...(caption ? { caption } : {}), bytes: bytes.toString('base64') });
    }
    const form = new FormData();
    form.append('chat_id', String(chatId));
    if (isTopicCtx(threadId)) form.append('message_thread_id', String(threadId));
    if (seconds) form.append('duration', String(seconds));
    if (caption) form.append('caption', caption);
    if (replyTo) form.append('reply_parameters', JSON.stringify(reply.reply_parameters));
    form.append('voice', new Blob([bytes], { type: 'audio/ogg' }), 'voice.ogg');
    return (await fetch(`${API_BASE}/sendVoice`, { method: 'POST', body: form, signal: AbortSignal.timeout(60_000), redirect: 'error' })).json();
  };
  const live = currentInteraction();
  const data = await withRetry(() => tgScheduler.run('sendVoice', { chat_id: chatId }, { priority: live ? 'high' : 'normal' }, exec), { attempts: 3 });
  if (data?.ok) return data.result;
  throw Object.assign(new Error(`TG sendVoice failed: ${data?.description || 'unknown error'}`), { tgData: data });
}

function startAgentFileSocket() {
  try { fs.rmSync(AGENT_FILE_SOCKET, { force: true }); } catch {}
  const server = net.createServer({ allowHalfOpen: true }, (conn) => {
    let raw = '', overflow = false;
    // A client may leave before the reply is written (timeout, killed task): without a listener that EPIPE ends the worker.
    conn.on('error', (err) => console.error('Agent file socket connection:', err.code || err.message));
    conn.setEncoding('utf8');
    conn.on('data', (chunk) => {
      if (overflow) return;
      raw += chunk;
      if (raw.length > 210000) { overflow = true; conn.end(JSON.stringify({ ok: false, error: 'Request too large.' })); }
    });
    conn.on('end', async () => {
      try {
        if (overflow) return;
        const req = JSON.parse(raw);
        if (raw.length > 20000 && req.orchestra?.action !== 'publish_post' && !req.cloudContract && !req.commit) throw Error('Request too large.');
        const supplied = Buffer.from(String(req.token || ''));
        const route = agentFileRoutes.get(String(req.token || ''));
        if (!route || supplied.length !== route.token.length || !timingSafeEqual(supplied, Buffer.from(route.token))) throw new Error('No active Telegram route for this agent task.');
        if (req.commit) { // a local commit on the task's own branch; the folder and the branch come from the route, not from the request
          const result = await commitWork(route.commit, req.commit, { hasSecret: leaks, active: () => agentFileRoutes.get(route.token) === route });
          console.log(JSON.stringify({ event: 'agent.commit', project: route.projectKey, branch: result.branch, commit: result.commit, files: result.files }));
          conn.end(JSON.stringify({ ok: true, result }));
          return;
        }
        if ((route.heartbeat || route.backlogRun) && !req.orchestra) throw Error('Background backlog routes do not permit this operation.');
        if (route.shortcutId && (!req.orchestra || !jarvis.waiting(route.shortcutId))) throw Error('Siri session unavailable');
        if (req.orchestra) {
          const result = await orchestra.tool(route, req.orchestra);
          conn.end(JSON.stringify({ ok: true, result }));
          return;
        }
        if (req.cloudCheck) {
          conn.end(JSON.stringify({ ok: true, allowed: !privacy.isPrivateAgent(route.agentId) || privacy.cloudWorkers() }));
          return;
        }
        if (req.cloudContract) {
          const result = await cloudContract.call(route, req.cloudContract);
          conn.end(JSON.stringify({ ok: true, result }));
          return;
        }
        if (req.watch) {
          const watch = await registerDeploymentWatch(route, req.watch);
          conn.end(JSON.stringify({ ok: true, watch }));
          return;
        }
        if (!route.artifacts) throw new Error('This task has no Telegram file route.');
        let scope = privacy.isPrivateAgent(route.agentId) ? route.artifactScope
          : restrictArtifactScope(route.artifactScope, privacy.sealedDirs(PROJECTS_DIR, worktreesRoot()));
        let files = req.files, staged = null, result;
        try {
          if (route.remote) { // the files are in the session checkout on another host: bring in exactly the named ones
            staged = fs.realpathSync(fs.mkdtempSync(path.join(TMP_DIR, 'remote-files-')));
            files = await route.remote.fetchFiles(files, staged);
            scope = { project: staged, workspace: null, managed: null, blocked: [] };
          }
          result = await deliverArtifacts(files, scope, route.artifacts, (file) => {
            if (agentFileRoutes.get(route.token) !== route) throw new Error('The task has ended.');
            return uploadArtifact(route, file);
          });
        } finally { if (staged) fs.rmSync(staged, { recursive: true, force: true }); }
        for (const item of result.sent) if (route.receipts && route.receipts.length < 50) route.receipts.push({ name: item.name, messageId: item.messageId });
        conn.end(JSON.stringify({ ok: true, ...result }));
      } catch (err) { conn.end(JSON.stringify({ ok: false, error: String(err?.message || err) })); }
    });
  });
  server.on('error', (err) => console.error('Agent file socket error:', err.message));
  server.listen(AGENT_FILE_SOCKET, () => fs.chmodSync(AGENT_FILE_SOCKET, 0o600));
}

function defaultProjectKey() {
  const requested = ENV.DEFAULT_PROJECT;
  return requested && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$/.test(requested) &&
    fs.existsSync(path.join(PROJECTS_DIR, requested)) ? requested : '_root';
}

function defaultState() {
  return {
    currentProject: defaultProjectKey(),
    currentAgent: DEFAULT_AGENT,
    models: {},
    efforts: {},
    conversations: {},
    history: {},
    contexts: {},
    msgRoutes: {},
    usage: { byConv: {}, byDay: {} },
    tmuxNotify: true,
    pendingAction: {},
    workspaceDirs: {},
    jobs: {},
    deploymentWatches: {},
    loops: {},
    codexBridgeEnabled: TRUSTED_OWNER,
    vastSession: null,
    secretInput: null,
    privacy: { projects: {} },
    onboarding: WORKER_MODE && !ADMIN_MODE ? { step: 'subscription' } : { step: 'done' },
  };
}

function migrateState(parsed) {
  const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isRecord(parsed)) throw new Error('Invalid state');
  const defaults = defaultState();
  for (const [key, value] of Object.entries(defaults)) {
    if (isRecord(value) && parsed[key] != null && !isRecord(parsed[key])) throw new Error('Invalid state field');
  }
  const next = { ...defaults, ...parsed };
  const newConvs = {};
  for (const [k, v] of Object.entries(next.conversations || {})) {
    newConvs[k.includes(':') ? k : `${k}:agy`] = v;
  }
  next.conversations = newConvs;

  const newHist = {};
  for (const [k, v] of Object.entries(next.history || {})) {
    newHist[k.includes(':') ? k : `${k}:agy`] = v;
  }
  next.history = newHist;
  if (!next.models) next.models = {};
  if (!next.efforts) next.efforts = {};
  if (!next.contexts) next.contexts = {};
  if (!next.msgRoutes) next.msgRoutes = {};
  if (!next.pendingAction) next.pendingAction = {};
  if (!next.workspaceDirs) next.workspaceDirs = {};
  if (!parsed.onboarding) next.onboarding = { step: 'done' };
  if (!next.jobs) next.jobs = {};
  if (!next.deploymentWatches) next.deploymentWatches = {};
  if (!next.loops) next.loops = {};
  // Fail closed: a damaged private-project list must stop the bot, never silently turn the privacy off.
  if (!isRecord(next.privacy)) next.privacy = { projects: {} };
  if (next.privacy.projects === undefined) next.privacy.projects = {};
  else if (!isRecord(next.privacy.projects)) throw new Error('Invalid state field');
  next.codexBridgeEnabled = next.codexBridgeEnabled === true;
  if (!next.usage) next.usage = { byConv: {}, byDay: {} };
  if (!next.usage.byConv) next.usage.byConv = {};
  if (!next.usage.byDay) next.usage.byDay = {};
  return next;
}

function loadState() {
  let raw;
  try {
    raw = fs.readFileSync(STATE_PATH, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return defaultState();
    throw new Error(`Cannot read state.json (${error.code}). Check file access before restarting.`);
  }
  try {
    return migrateState(JSON.parse(raw));
  } catch {
    // JSON parser errors can include private message content.
    throw new Error('Cannot load state.json. Repair or restore the original file before restarting.');
  }
}

// Persistence is debounced + async (state-store.mjs); the write is flushed synchronously on exit.
let state = loadState();
setDefaultLocale(state.ownerLocale);
const stateStore = createStateStore(STATE_PATH, () => state);
function saveState() { stateStore.save(); }
// Cross-process consumers (gateway approval checks) must see these writes immediately: write through.
function saveStateNow() { stateStore.save(); stateStore.flushSync(); }
// Private contour: the policy decides routing, the sealed-folder list is mirrored to a file the guard hook reads.
const PRIVATE_DIRS_FILE = path.join(DATA_DIR, 'private-dirs.json');
function syncPrivateDirs() {
  try {
    const tmp = `${PRIVATE_DIRS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ dirs: privacy.sealedDirs(PROJECTS_DIR, worktreesRoot()) }), { mode: 0o600 });
    fs.renameSync(tmp, PRIVATE_DIRS_FILE);
  } catch (error) { console.error('private dirs sync failed:', error.message); }
}
const privacy = createPrivacy({ state, env: ENV, save: () => { saveStateNow(); syncPrivateDirs(); } });
// Cloud contractor for the private agent (docs/private-mode.md): the cloud works in a throwaway folder outside the projects directory.
const cloudContract = createCloudContract({
  privacy, env: ENV, projectsDir: PROJECTS_DIR, tmpRoot: os.tmpdir(),
  resolveBin: id => registry.getExact(id)?.resolvedBin || id,
  envFor: id => (id === 'claude' ? helperClaudeEnv() : agentEnv({}, id)),
  codexModels: () => registry.getExact('codex')?.listModels?.(registry.getExact('codex').resolvedBin) || [],
  guardCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(BOT_DIR, 'scripts', 'contract-guard.mjs'))}`,
  audit: entry => { console.log(`Vast called ${entry.agent} as a cloud contractor (${entry.ok ? 'ok' : entry.error})`); try { fs.appendFileSync(path.join(DATA_DIR, 'cloud-contracts.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 }); } catch {} },
});
process.on('exit', () => { try { stateStore.flushSync(); } catch (err) { console.error('state flush failed:', err.message); } });

// Several Claude subscriptions: sessions are balanced by load (or follow CLAUDE_SUB_PRIORITY) and pinned to the account they started on.
// Client workers always use their own single login.
const claudeSubs = CLIENT ? { subs: parseSubscriptions({}).subs, errors: [] } : parseSubscriptions(ENV);
const claudePriority = CLIENT ? { priority: [], errors: [] } : parsePriority(ENV, claudeSubs.subs);
const claudeOff = CLIENT ? { disabled: [], errors: [] } : parseDisabled(ENV, claudeSubs.subs);
const claudeReserve = CLIENT ? { reserve: null, errors: [] } : parseReserve(ENV, claudeSubs.subs, claudeOff.disabled);
for (const error of [...claudeSubs.errors, ...claudePriority.errors, ...claudeOff.errors, ...claudeReserve.errors]) console.error(`Claude subscriptions: ${error}`);
const claudePool = createClaudePool({
  subs: claudeSubs.subs, priority: claudePriority.priority, disabled: claudeOff.disabled, reserve: claudeReserve.reserve, getState: () => state, save: () => saveState(), homeDir: HOME,
  cooldownMs: Math.max(1, Number(ENV.CLAUDE_SUB_COOLDOWN_MIN) || 30) * 60_000,
});
// Helper calls (chat titles, channel assistant, cloud contractor) follow CLAUDE_SUB_PRIORITY too and skip a limited account.
const helperClaudeEnv = () => agentEnv({}, 'claude', claudePool.get(claudePool.freeSub() || claudePool.limitFor({}).subId));
// Other machines for Claude sessions (docs/specs/multi-host.md). Never for client workers.
const hostRegistry = CLIENT ? parseHosts({}) : parseHosts(ENV);
for (const error of hostRegistry.errors) console.error(`Hosts: ${error}`);
const remoteHosts = createRemoteHosts({ config: hostRegistry, getState: () => state, save: () => saveState(), dataDir: DATA_DIR,
  bridge: path.join(BOT_DIR, 'scripts', 'agent-bridge.mjs'), sshBin: ENV.ORBIT_SSH_BIN || 'ssh' });
startAgentFileSocket();
let VAST_ENDPOINT;
try { VAST_ENDPOINT = vastEndpoint(ENV.VAST_ENDPOINT); }
catch (error) { console.error(`Vast: ${error.message} Using the default.`); VAST_ENDPOINT = vastEndpoint(''); }
const vastService = createVastSession({ endpoint: VAST_ENDPOINT });
const vastCoordinator = createVastCoordinator({
  read: () => state.vastSession,
  write: (next) => { state.vastSession = next; saveState(state); },
  service: vastService,
  notify: (chatId, threadId, message) => tgSend(chatId, threadId, message),
  select: (chatId, threadId) => {
    const ctx = getCtx(chatId, threadId);
    if (!ctx.isTopic || !ctx.raw.closed) setCtxAgent(ctx, 'vast');
  },
});
// Stop the GPU after VAST_IDLE_MINUTES without work (default 30, 0 = never) so an idle model does not keep billing.
function touchVast() { state.vastActivityAt = Date.now(); saveState(state); }
async function stopVast() {
  for (const [key, job] of activeJobs) if (job.agentId === 'vast') stopJob(key, true);
  let stopped = await vastCoordinator.stop();
  if (!stopped) {
    const active = await vastService.activeUnit();
    if (active) {
      await vastService.stop(active);
      stopped = true;
    }
  }
  return stopped;
}
const vastIdle = createVastIdle({
  minutes: idleMinutes(ENV.VAST_IDLE_MINUTES),
  read: () => state.vastSession,
  activityAt: () => state.vastActivityAt || 0,
  busy: () => [...activeJobs.values()].some(job => job.agentId === 'vast') ||
    Object.values(state.jobs).some(job => [job?.active, ...(job?.queued || [])].some(task => task?.agentId === 'vast')),
  stop: stopVast,
  notify: (chatId, threadId, text) => tgSend(chatId, threadId, text),
  log: entry => console.error(JSON.stringify(entry)),
});
const vastKeyStore = createVastKeyStore({ filePath: ENV.VAST_ENV_FILE || undefined });
const secretTimeoutMs = (() => {
  const n = Number(ENV.ORBIT_SECRET_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 100 && n <= 600_000 ? n : undefined;
})();
const secretGuardMs = (() => {
  const n = Number(ENV.ORBIT_SECRET_GUARD_MS);
  return Number.isFinite(n) && n >= 100 && n <= 3_600_000 ? n : undefined;
})();
// Speech keys: saved in the bot (/settings -> Voice) or taken from the server settings. Hosted clients never use the
// operator's keys, only their own.
const voiceKeys = createVoiceKeyStore({ filePath: path.join(DATA_DIR, 'voice.env'), env: CLIENT ? {} : ENV });
const voiceSetup = createVoiceSetup({
  store: voiceKeys, env: ENV, apply: () => applyVoiceKeys(),
  hasFfmpeg: () => Boolean(findBinary('ffmpeg')), hasLocalVoice: () => Boolean(shortcutTts),
  ...(secretTimeoutMs !== undefined ? { timeoutMs: secretTimeoutMs } : {}),
});
const secretInput = createSecretInput({
  state,
  voice: voiceSetup,
  saveNow: saveStateNow,
  store: vastKeyStore,
  ownerId: OWNER_ID,
  isTrusted: TRUSTED_OWNER,
  tmaUrl: (!WORKER_MODE || ADMIN_MODE) && /^https:\/\//.test(ENV.TMA_URL || '') ? ENV.TMA_URL : '',
  deleteMessage: (chatId, messageId) => tg('deleteMessage', { chat_id: chatId, message_id: messageId }),
  notify: (chatId, threadId, text, extra) => tgSend(chatId, threadId, text, extra),
  vastRunning: () => Boolean(state.vastSession && ['starting', 'ready'].includes(state.vastSession.phase)),
  log: entry => console.error(JSON.stringify(entry)),
  ...(secretTimeoutMs !== undefined ? { timeoutMs: secretTimeoutMs } : {}),
  ...(secretGuardMs !== undefined ? { guardMs: secretGuardMs } : {}),
});
if (['device', 'agy_launch', 'agy_code', 'agy_wait'].includes(state.onboarding.step)) state.onboarding.step = 'auth';
saveState(state);
stateStore.flushSync(); // startup only: the file must exist before the first update

// --- Context & Topic helpers ---
function getThreadId(msg) {
  if (!msg) return 0;
  if (msg.is_topic_message && msg.message_thread_id && msg.message_thread_id > 1) {
    return msg.message_thread_id;
  }
  return 0;
}

function makeCtxKey(chatId, threadId) {
  return `${chatId}:${threadId || 0}`;
}

function isTopicCtx(threadId) {
  return Boolean(threadId && threadId > 1);
}

function getCtx(chatId, threadId) {
  const key = makeCtxKey(chatId, threadId);
  if (isTopicCtx(threadId)) {
    if (!state.contexts[key]) {
      state.contexts[key] = {
        chatId,
        threadId,
        projectKey: defaultProjectKey(),
        agentId: DEFAULT_AGENT,
        convId: null,
        models: {},
        efforts: {},
      };
      saveState(state);
    }
    const c = state.contexts[key];
    if (!c.models) c.models = {};
    if (!c.efforts) c.efforts = {};
    return { key, isTopic: true, chatId, threadId, ...c, raw: c };
  }
  // DM or General topic uses global default context
  const projectKey = state.currentProject || defaultProjectKey();
  const agentId = state.currentAgent || DEFAULT_AGENT;
  const sk = `${projectKey}:${agentId}`;
  return {
    key,
    isTopic: false,
    chatId,
    threadId: 0,
    projectKey,
    agentId,
    convId: state.conversations[sk] || null,
    models: state.models,
    efforts: state.efforts,
    raw: null,
  };
}

function getCtxWorkdir(ctx) {
  const base = getProjectDir(ctx.projectKey);
  const saved = ctx.isTopic ? ctx.raw.workdir : state.workspaceDirs[`${ctx.key}:${ctx.projectKey}`];
  // A topic may have lost its choice while the session still belongs to a folder.
  const session = ctx.convId && state.history[`${ctx.projectKey}:${ctx.agentId}`]?.find((c) => c.id === ctx.convId)?.workdir;
  // A Codex session works in a copy of its own also when the chat has the main folder selected (placeCodexTask).
  const wanted = ctx.agentId === 'codex' && session && saved && registeredWorktree(base, saved) === registeredWorktree(base, base) ? session : saved || session;
  // A removed worktree stays the answer: it is put back before anything runs there, so the session keeps its dialog.
  return registeredWorktree(base, wanted) || (reclaimedInfo(base, ctx.projectKey, wanted) ? wanted : base);
}
const reclaimedInfo = (base, projectKey, dir) => reclaimedWorktree(base, projectKey, dir, state.reclaimedWorktrees);

function setCtxWorkdir(ctx, dir, owned = false) {
  const resolved = registeredWorktree(getProjectDir(ctx.projectKey), dir);
  if (!resolved) throw new Error(t('The folder is not registered as a project worktree.'));
  if (ctx.isTopic) {
    ctx.raw.workdir = resolved;
    if (owned) (ctx.raw.ownedWorktrees ||= []).push({ projectKey: ctx.projectKey, dir: resolved });
  } else state.workspaceDirs[`${ctx.key}:${ctx.projectKey}`] = resolved;
  saveState(state);
}

function workspaceMenuPayload(ctx) {
  const base = getProjectDir(ctx.projectKey);
  const trees = worktreeList(base).slice(0, 20);
  if (!trees.length) return { text: t('🌿 This is not a Git repository.'), reply_markup: { inline_keyboard: [[{ text: t('⬅️ Menu'), callback_data: 'menu' }]] } };
  const selected = getCtxWorkdir(ctx);
  const branches = localBranches(base).filter((name) => !trees.some((tree) => tree.branch === name)).slice(0, 20);
  const rows = trees.map((tree, i) => [{ text: `${tree.dir === selected ? '✅' : '🌿'} ${tree.branch.slice(0, 45)}`, callback_data: `ws:${i}` }]);
  branches.forEach((name, i) => rows.push([{ text: t('↗️ {name} (create worktree)', { name: name.slice(0, 45) }), callback_data: `wsbranch:${i}` }]));
  rows.push([{ text: t('➕ New branch + worktree'), callback_data: 'ws_new' }]);
  rows.push([{ text: t('⬅️ Menu'), callback_data: 'menu' }]);
  return {
    text: t('🌿 <b>Branch and working folder</b> · {label}\nCurrent: <code>{branch}</code>\nFolder: <code>{folder}</code>\n\nYour choice affects new tasks. Agents that are already running keep working in their own folders.', { label: escapeHtml(getProjectLabel(ctx.projectKey)), branch: escapeHtml(branchName(selected)), folder: escapeHtml(selected) }),
    reply_markup: { inline_keyboard: rows },
  };
}

function setCtxProject(ctx, projectKey) {
  if (ctx.isTopic) {
    ctx.raw.projectKey = projectKey;
    ctx.raw.convId = null;
    ctx.raw.workdir = null;
  } else {
    state.currentProject = projectKey;
  }
  saveState(state);
}

function setCtxAgent(ctx, agentId) {
  if (ctx.isTopic) {
    ctx.raw.agentId = agentId;
    ctx.raw.convId = null;
  } else {
    state.currentAgent = agentId;
  }
  saveState(state);
}

function setCtxConv(ctx, convId) {
  if (ctx.isTopic) {
    ctx.raw.convId = convId || null;
  } else {
    const sk = `${ctx.projectKey}:${ctx.agentId}`;
    if (convId) state.conversations[sk] = convId;
    else delete state.conversations[sk];
  }
  saveState(state);
}

function setCtxModel(ctx, agentId, modelId) {
  const bag = ctx.isTopic ? ctx.raw.models : state.models;
  if (modelId) bag[agentId] = modelId;
  else delete bag[agentId];
  saveState(state);
}

function setCtxEffort(ctx, agentId, level) {
  const bag = ctx.isTopic ? ctx.raw.efforts : state.efforts;
  if (level) bag[agentId] = level;
  else delete bag[agentId];
  saveState(state);
}

function getJobKey(ctx) {
  const workdir = getCtxWorkdir(ctx);
  if (ctx.isTopic) return `topic:${ctx.chatId}:${ctx.threadId}:${workdir}`;
  return `dm:${ctx.chatId}:${ctx.projectKey}:${ctx.agentId}:${workdir}`;
}

function listProjects() {
  try {
    return fs.readdirSync(PROJECTS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.')
        && !/(^|-)(worktree-)?archive-\d{6,}$/.test(d.name)
        && !isLinkedWorktreeDir(path.join(PROJECTS_DIR, d.name)))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

// Client mode never runs agents in the shared projects root or in a vanished folder.
const clientMode = () => WORKER_MODE && !ADMIN_MODE;
function clientNeedsProject(projectKey) {
  return clientMode() && (!projectKey || projectKey === '_root' || !listProjects().includes(projectKey));
}

// Explains the next step instead of launching; never creates or selects a project by itself.
async function clientProjectGate(ctx, requested = {}) {
  if (!clientNeedsProject(requested.projectKeyOverride || ctx.projectKey)) return false;
  const none = listProjects().length === 0;
  await tgSend(ctx.chatId, ctx.threadId, none
    ? t('📂 You need a first project first: you don\'t have any project folders yet. The request was not started. Create a project with the button below and send your request again.')
    : t('📂 Pick a project first: requests are not run in the shared folder. The request was not started. Pick a project with the button below and send your request again.'), {
    reply_markup: { inline_keyboard: [
      ...(none ? [] : [[{ text: t('📂 Pick a project'), callback_data: 'projects' }]]),
      [{ text: t('➕ Create project'), callback_data: 'new_project' }],
    ] },
  }).catch(() => null);
  return true;
}

function getProjectDir(projectKey) {
  if (!projectKey || projectKey === '_root') return PROJECTS_DIR;
  const full = path.join(PROJECTS_DIR, projectKey);
  if (CLIENT && (path.dirname(full) !== PROJECTS_DIR || path.basename(full) !== projectKey ||
      !fs.lstatSync(full, {throwIfNoEntry:false})?.isDirectory())) throw Error(t('Project unavailable'));
  return fs.existsSync(full) ? full : PROJECTS_DIR;
}

function getProjectLabel(projectKey) {
  return !projectKey || projectKey === '_root' ? t('General (projects)') : privacy.label(projectKey);
}

function fmtTokens(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

function threadExtra(threadId) {
  return isTopicCtx(threadId) ? { message_thread_id: threadId } : {};
}

// 429 backoff is per chat: a flooded forum group must not freeze the owner's private chat (or other groups).
// Calls without a chat (getMe, setMyCommands...) share the '*' key. answerCallbackQuery never waits.
const telegramBackoffUntil = new Map();
const backoffKey = (body) => (body?.chat_id != null ? String(body.chat_id) : '*');

const tgScheduler = createScheduler({ log: metricSink() });
const uiLatency = createLatencyMeter({ log: metricSink() });

// opts.priority: 'high' | 'normal' (default) | 'status' (coalesced edits) | 'typing' (dropped without spare budget); opts.key names a status message.
// Inside an owner interaction (a tap or a message being handled, see ui-latency.mjs) normal and typing calls are 'high':
// the owner's own reaction goes ahead of the status edits of running sessions in the same chat budget.
async function tg(method, body = {}, opts = {}) {
  body = safeHtmlBody(maskSecrets(body));
  const raw = async () => {
    opts.onStart?.(); // out of the queue: from here the message may exist
    if (WORKER_MODE) return gatewayCall(method, body);
    const res = await fetch(`${API_BASE}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.json();
  };
  const live = currentInteraction();
  const runOpts = live && (!opts.priority || opts.priority === 'normal' || opts.priority === 'typing') ? { ...opts, priority: 'high' } : opts;
  const key = backoffKey(body);
  const data = await withRetry(async () => {
    const delay = (telegramBackoffUntil.get(key) || 0) - Date.now();
    if (method !== 'answerCallbackQuery' && delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const out = await tgScheduler.run(method, body, runOpts, raw);
    // A chat action is best effort: its 429 must not hold back the chat's real messages.
    if (out && !out.ok && out.error_code === 429 && body.chat_id != null && method !== 'sendChatAction') tgScheduler.limited(body.chat_id, Number(out.parameters?.retry_after) || 5);
    return out;
  }, { attempts: method === 'sendChatAction' ? 1 : 5, onWait: (ms) => {
    if (method === 'answerCallbackQuery') return;
    telegramBackoffUntil.set(key, Math.max(telegramBackoffUntil.get(key) || 0, Date.now() + ms));
    if (telegramBackoffUntil.size > 500) for (const [k, until] of telegramBackoffUntil) if (until < Date.now()) telegramBackoffUntil.delete(k);
  } });
  uiLatency.completed(method, Boolean(data?.ok));
  if (data.ok) return data.result;
  const err = new Error(`TG ${method} failed: ${data.description || 'unknown error'}`);
  err.tgData = data;
  throw err;
}

async function tgSend(chatId, threadId, text, extra = {}) {
  return tg('sendMessage', {
    chat_id: chatId,
    ...threadExtra(threadId),
    text,
    ...extra,
  });
}

async function tgSendDocument(chatId, threadId, filename, content, caption = '') {
  content = maskSecrets(content);
  caption = maskSecrets(caption);
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (isTopicCtx(threadId)) form.append('message_thread_id', String(threadId));
  if (caption) form.append('caption', caption.slice(0, 1000));
  form.append('document', new Blob([content], { type: 'text/plain;charset=utf-8' }), filename);
  const data = WORKER_MODE
    ? await gatewayCall('sendDocument', { chat_id: chatId, message_thread_id: threadId || undefined,
      caption: caption.slice(0, 1000), filename, bytes: Buffer.from(content).toString('base64') })
    : await (await fetch(`${API_BASE}/sendDocument`, { method: 'POST', body: form })).json();
  if (!data.ok) throw new Error(`TG sendDocument failed: ${data.description || res.status}`);
  return data.result;
}

const ONBOARD_AGENTS = ['agy', 'claude', 'codex', 'gemini'];
const ONBOARD_KEYS = { claude: 'CLAUDE_CODE_OAUTH_TOKEN', gemini: 'GEMINI_API_KEY' };
let authSession = null;

async function agyLoggedIn(agent) {
  try {
    const { stdout: output } = await execFileAsync(agent.resolvedBin, ['models'], {
      cwd: HOME, env: agentEnv({}, 'agy'), encoding: 'utf8', timeout: 8000,
    });
    return /^[a-z0-9._-]+\t+\S+/im.test(output);
  } catch { return false; }
}

async function codexLoggedIn(agent) {
  try {
    await execFileAsync(agent.resolvedBin, ['login', 'status'], {
      cwd: HOME, env: agentEnv({}, 'codex'), timeout: 8000,
    });
    return true;
  } catch { return false; }
}

function startCodexLogin(chatId, agent) {
  const child = spawn(agent.resolvedBin, ['login', '--device-auth'], {
    cwd: HOME, env: agentEnv({}, 'codex'), stdio: ['ignore', 'pipe', 'pipe'],
  });
  const session = { provider: 'codex', child, output: '', sent: '', timer: null };
  authSession = session;
  const publish = () => {
    if (authSession !== session) return;
    const text = session.output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
    if (text && text !== session.sent) {
      session.sent = text;
      tgSend(chatId, 0, `Codex: ${text.slice(-3000)}`).catch(() => {});
    }
  };
  const collect = (chunk) => {
    session.output = (session.output + chunk.toString('utf8')).slice(-5000);
    clearTimeout(session.timer);
    session.timer = setTimeout(publish, 500);
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('error', () => {});
  child.on('close', (code) => {
    clearTimeout(session.timer);
    if (authSession !== session) return;
    publish();
    authSession = null;
    state.onboarding = { ...state.onboarding, step: 'auth', authenticated: code === 0 };
    saveState(state);
    tgSend(chatId, 0, code === 0
      ? t('Codex sign-in finished. Press "Check and start".')
      : t('Codex sign-in did not finish. Check the message above and try again.'),
    { reply_markup: onboardingPayload().reply_markup }).catch(() => {});
  });
  session.timeout = setTimeout(() => child.kill('SIGTERM'), 10 * 60 * 1000);
  child.on('close', () => clearTimeout(session.timeout));
}

function startAgyLogin(chatId, agent) {
  const quotedBin = `'${agent.resolvedBin.replaceAll("'", "'\\''")}'`;
  const child = spawn('/usr/bin/script', ['-q', '-f', '-e', '-E', 'never', '-c', `exec ${quotedBin}`, '/dev/null'], {
    cwd: HOME, env: agentEnv({ TERM: 'xterm', BROWSER: '/bin/false' }, 'agy'),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const session = { provider: 'agy', child, output: '', selected: false, urlSent: false };
  authSession = session;
  const collect = (chunk) => {
    if (authSession !== session) return;
    session.output = (session.output + chunk.toString('utf8')).slice(-20000);
    const visible = session.output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    if (!session.selected && /Select login method:/i.test(visible) && /1\.\s*Google OAuth/i.test(visible)) {
      session.selected = true;
      child.stdin.write('\r');
    }
    if (session.urlSent) return;
    if (!/paste the authorization code below/i.test(visible)) return;
    const links = [...session.output.matchAll(/\x1b\]8;;(https:\/\/[^\s\x07\x1b]+)(?:\x07|\x1b\\)/g)];
    if (!links.length) return;
    const url = links.at(-1)[1];
    session.urlSent = true;
    if (url.length > 3000) {
      tgSend(chatId, 0, t('The sign-in link is too long for the chat. Cancel the sign-in and try again.')).catch(() => {});
      return;
    }
    state.onboarding.step = 'agy_code';
    saveState(state);
    tgSend(chatId, 0, t('Open the link received directly from agy:\n{url}\n\nIf the browser asks for a confirmation code, finish signing in there. If it returns an authorization code or a redirect URL with code=, send it here as a separate message - the bot will delete the message right away.', { url }),
    { disable_web_page_preview: true, reply_markup: onboardingPayload().reply_markup }).catch(() => {});
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('error', () => {});
  child.on('close', async () => {
    clearTimeout(session.timeout);
    if (authSession !== session) return;
    authSession = null;
    const success = await agyLoggedIn(agent);
    state.onboarding.step = 'auth';
    saveState(state);
    tgSend(chatId, 0, success
      ? t('Antigravity sign-in confirmed. Press "Check and start".')
      : t('Antigravity sign-in was interrupted. Start it again or pick another agent.'),
    { reply_markup: onboardingPayload().reply_markup }).catch(() => {});
  });
  session.timeout = setTimeout(() => child.kill('SIGTERM'), 10 * 60 * 1000);
}

function stopOnboardingLogin() {
  if (!authSession) return;
  const { child } = authSession;
  authSession = null;
  child.kill('SIGTERM');
}

let gitAuthSession = null;

function githubEnvironment() {
  const env = agentEnv({ BROWSER: '/bin/true', GIT_TERMINAL_PROMPT: '0' });
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  delete env.GH_ENTERPRISE_TOKEN;
  delete env.GITHUB_ENTERPRISE_TOKEN;
  delete env.GIT_ASKPASS;
  return env;
}

async function githubStatus(gh) {
  try {
    await execFileAsync(gh, ['auth', 'status', '--hostname', 'github.com'], {
      cwd: HOME, env: githubEnvironment(), timeout: 8000,
    });
    return true;
  } catch { return false; }
}

function stopGitLogin() {
  if (!gitAuthSession) return;
  const session = gitAuthSession;
  gitAuthSession = null;
  clearTimeout(session.timeout);
  try { process.kill(-session.child.pid, 'SIGTERM'); } catch {}
}

function startGitLogin(chatId, gh) {
  const quoted = `'${gh.replaceAll("'", "'\\''")}'`;
  const child = spawn('/usr/bin/script', ['-q', '-f', '-e', '-E', 'never', '-c',
    `exec ${quoted} auth login --web --git-protocol https --skip-ssh-key`, '/dev/null'], {
    cwd: HOME, env: githubEnvironment(), stdio: ['pipe', 'pipe', 'pipe'], detached: true,
  });
  const session = { child, output: '', sent: false, accepted: false, timeout: null };
  gitAuthSession = session;
  const collect = (chunk) => {
    if (gitAuthSession !== session) return;
    session.output = (session.output + chunk.toString('utf8')).slice(-6000);
    const text = session.output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ');
    const code = text.match(/one-time code:\s*([a-z0-9]{4}-[a-z0-9]{4})\b/i)?.[1];
    const url = text.match(/https:\/\/github\.com\/login\/device\b[^\s<>"']*/i)?.[0];
    if (code && url && !session.sent) {
      session.sent = true;
      tgSend(chatId, 0, t('Open the link issued by GitHub CLI: {url}\nEnter the one-time code: <code>{code}</code>\n\nThe code is entered on the website; do not send your password or token to Telegram.', { url, code: escapeHtml(code) }), {
        parse_mode: 'HTML', disable_web_page_preview: true,
        reply_markup: { inline_keyboard: [[{ text: t('Cancel sign-in'), callback_data: 'git:cancel' }]] },
      }).catch(() => {});
    }
    if (!session.accepted && /press enter to open/i.test(text)) {
      session.accepted = true;
      child.stdin.write('\r');
    }
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('error', () => {});
  child.on('close', async (code) => {
    clearTimeout(session.timeout);
    if (gitAuthSession !== session) return;
    gitAuthSession = null;
    if (code !== 0 || !session.sent || !(await githubStatus(gh))) {
      tgSend(chatId, 0, t('GitHub sign-in did not finish. Run /git and try again.')).catch(() => {});
      return;
    }
    try {
      execFileSync(gh, ['auth', 'setup-git', '--hostname', 'github.com'], {
        cwd: HOME, env: githubEnvironment(), timeout: 8000, stdio: 'ignore',
      });
      const pending = state.pendingAction[makeCtxKey(chatId, 0)];
      if (pending?.type === 'new_project') {
        showProjectRepositories(chatId, 0, { key: makeCtxKey(chatId, 0) }, (payload) =>
          tgSend(chatId, 0, payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup })).catch(() => {});
      } else {
        tgSend(chatId, 0, t('GitHub is connected for your server account. Git clone/pull/push now use your access; permissions for specific repositories are set in GitHub.')).catch(() => {});
      }
    } catch {
      tgSend(chatId, 0, t('GitHub sign-in succeeded, but the Git credential helper could not be configured. Ask the administrator to check the log and run /git again.')).catch(() => {});
    }
  });
  session.timeout = setTimeout(() => {
    if (gitAuthSession !== session) return;
    stopGitLogin();
    tgSend(chatId, 0, t('The sign-in timed out. Run /git to try again.')).catch(() => {});
  }, 10 * 60 * 1000);
}

async function projectRepositories(gh) {
  const { stdout } = await execFileAsync(gh, ['api', '--paginate', '--jq', '.[].full_name', 'user/repos?per_page=100&sort=updated'], {
    cwd: HOME, env: githubEnvironment(), timeout: 30000, maxBuffer: 2 * 1024 * 1024,
  });
  return stdout.trim().split('\n').filter((name) =>
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name));
}

function projectRepositoryPayload(pending, page = 0) {
  const offset = page * 10;
  const rows = pending.repositories.slice(offset, offset + 10).map((name, index) => [{
    text: name.slice(0, 60), callback_data: `project_repo:${pending.nonce}:${offset + index}`,
  }]);
  const pages = [];
  if (page > 0) pages.push({ text: '⬅️', callback_data: `project_page:${pending.nonce}:${page - 1}` });
  if (offset + 10 < pending.repositories.length) pages.push({ text: '➡️', callback_data: `project_page:${pending.nonce}:${page + 1}` });
  if (pages.length) rows.push(pages);
  rows.push([{ text: t('📁 Empty project'), callback_data: 'project_empty' }]);
  rows.push([{ text: t('❌ Cancel'), callback_data: 'cancel_pending' }]);
  return { text: t('<b>Choose a GitHub repository</b> ({count} available). The bot clones it into a separate folder{topic}.', { count: pending.repositories.length, topic: pending.isForumChat ? t(' and creates a topic') : '' }),
    reply_markup: { inline_keyboard: rows } };
}

async function showProjectRepositories(chatId, threadId, ctx, editOrSend) {
  const gh = findBinary('gh', ENV.GH_BIN);
  const pending = state.pendingAction[ctx.key];
  if (!pending || pending.type !== 'new_project') return;
  if (!gh) {
    await editOrSend({ text: t('GitHub CLI is not installed on the server. Ask the administrator to install gh or create an empty project.'),
      reply_markup: { inline_keyboard: [[{ text: t('📁 Empty project'), callback_data: 'project_empty' }], [{ text: t('❌ Cancel'), callback_data: 'cancel_pending' }]] } });
    return;
  }
  if (!(await githubStatus(gh))) {
    const canLogin = WORKER_MODE && chatId === OWNER_ID && !threadId;
    const hint = canLogin ? t('Sign in through the browser with a one-time code, and your repositories will appear here.') :
      !WORKER_MODE ? t('Connect GitHub CLI for the server account and repeat the project creation.') :
        t('To connect, send /git in a private chat with the bot, then repeat the project creation.');
    await editOrSend({ text: t('GitHub is not connected yet. {hint}', { hint }),
      reply_markup: { inline_keyboard: [
        ...(canLogin ? [[{ text: t('🔐 Connect GitHub'), callback_data: 'git:login' }]] : []),
        [{ text: t('🔄 Check again'), callback_data: 'project_refresh' }],
        [{ text: t('📁 Empty project'), callback_data: 'project_empty' }],
        [{ text: t('❌ Cancel'), callback_data: 'cancel_pending' }],
      ] } });
    return;
  }
  try {
    const repositories = await projectRepositories(gh);
    if (state.pendingAction[ctx.key] !== pending) return;
    pending.repositories = repositories;
    pending.nonce = randomBytes(4).toString('hex');
    saveState(state);
    await editOrSend(projectRepositoryPayload(pending));
  } catch (err) {
    if (state.pendingAction[ctx.key] !== pending) return;
    await editOrSend({ text: t('Could not get the repository list: {message}', { message: escapeHtml(err.message) }),
      reply_markup: { inline_keyboard: [[{ text: t('🔄 Retry'), callback_data: 'project_refresh' }], [{ text: t('📁 Empty project'), callback_data: 'project_empty' }]] } });
  }
}

const PROJECT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$/;
const PROJECT_CANCEL = [[{ text: t('❌ Cancel'), callback_data: 'cancel_pending' }]];
// Creates only the folder the user explicitly named. An existing own project is attached, not touched;
// names that could not appear in the project list (archive-like) or collide with a file are refused.
function createEmptyProject(name) {
  if (!PROJECT_NAME.test(name)) return { error: t('⚠️ Use only Latin letters, digits, <code>-</code>, <code>_</code> or <code>.</code> (up to 61 characters). Try again or cancel:') };
  if (/(^|-)(worktree-)?archive-\d{6,}$/.test(name)) return { error: t('⚠️ This name is reserved for archives and will not appear in the project list. Choose another one:') };
  const targetDir = path.join(PROJECTS_DIR, name);
  let stat = null;
  try { stat = fs.statSync(targetDir); } catch (err) { if (err.code !== 'ENOENT') return { error: t('❌ Could not check the folder. Choose another name or cancel:') }; }
  if (stat && !stat.isDirectory()) return { error: t('⚠️ This name is taken by a file. Choose another one:') };
  if (stat) return listProjects().includes(name) ? { existing: true } : { error: t('⚠️ This folder is not suitable as a project. Choose another name:') };
  try { fs.mkdirSync(PROJECTS_DIR, { recursive: true }); fs.mkdirSync(targetDir); } catch { return { error: t('❌ Could not create the folder: check permissions. Choose another name or cancel:') }; }
  return { created: true };
}

async function finishNewProject(chatId, threadId, ctx, projectKey, pending, cloned = false, existing = false, attachedFolder = false) {
  const targetDir = path.join(PROJECTS_DIR, projectKey);
  delete state.pendingAction[ctx.key];
  saveState(state);
  const kind = attachedFolder ? t('The folder already existed - attached it') : existing ? t('Project (already cloned)') : cloned ? t('Repository') : t('Folder');
  if (pending.isForumChat) {
    try {
      const old = Object.values(state.contexts).find((c) => c.chatId === chatId && c.projectKey === projectKey && !c.isTemp && !c.closed);
      if (existing && old) {
        const url = topicDeepLink(chatId, old.threadId);
        await tgSend(chatId, threadId, t('✅ Project <code>{targetDir}</code> is already connected - its topic exists.', { targetDir: escapeHtml(targetDir) }), {
          parse_mode: 'HTML',
          ...(url ? { reply_markup: { inline_keyboard: [[{ text: t('➡️ Open topic'), url }]] } } : {}),
        });
        return;
      }
      const created = await createProjectTopic(chatId, projectKey);
      await tgSend(chatId, threadId, t('✅ {kind} <code>{targetDir}</code> and topic <b>{name}</b> created!', { kind, targetDir: escapeHtml(targetDir), name: escapeHtml(created.name) }), { parse_mode: 'HTML' });
      return;
    } catch (err) {
      await tgSend(chatId, threadId, t('✅ {kind} created, but the topic could not be created: {message}', { kind, message: escapeHtml(err.message) }), { parse_mode: 'HTML' });
    }
  }
  setCtxProject(ctx, projectKey);
  const p = mainMenuPayload(getCtx(chatId, threadId), pending.isForumChat);
  await tgSend(chatId, threadId, t('✅ {kind} <code>{targetDir}</code> is ready, switched to project <b>{projectKey}</b>.\n\n{text}', { kind, targetDir: escapeHtml(targetDir), projectKey: escapeHtml(projectKey), text: p.text }), { parse_mode: 'HTML', reply_markup: p.reply_markup });
}

async function githubPayload() {
  const gh = findBinary('gh', ENV.GH_BIN);
  const connected = gh && await githubStatus(gh);
  return {
    text: t('<b>GitHub for your server account</b>\n\n{status}\nA connection is needed for private repositories and push; it is not needed for local Git. Signing in only grants access to repositories your GitHub account already has rights to. Do not send your password or token to Telegram.', { status: connected ? t('✅ Signed in.') : gh ? t('Not connected.') : t('GitHub CLI is not installed on the server; ask the administrator to install gh.') }),
    reply_markup: { inline_keyboard: [
      ...(gh ? [[{ text: t('Sign in through the browser'), callback_data: 'git:login' }]] : []),
      [{ text: t('Check connection'), callback_data: 'git:check' }],
      [{ text: t('⬅️ Menu'), callback_data: 'menu' }],
    ] },
  };
}

function setupStatus() {
  const selected = CLIENT && state.onboarding.step !== 'done' ? state.onboarding.agentId : state.currentAgent;
  const agents = registry.list().filter(a => a.id !== 'vast' && a.resolvedBin).map(a => a.id);
  return readiness({ agents, selected, personal:!CLIENT,
    authenticated: !CLIENT || (state.onboarding.step === 'done' && state.onboarding.agentId === selected),
    projects:listProjects().length,
    voice:{piper:!!shortcutTts, fish:!!fish, groq:!!voiceKeys.get('STT_API_KEY')},
  });
}

function clientChecklist() {
  const active = state.onboarding.step !== 'done';
  const next = active ? onboardingPayload() : null;
  const rows = next?.reply_markup.inline_keyboard || [[
    {text:t('📂 Projects'), callback_data:'projects'}, {text:t('🧠 Agents'), callback_data:'agents'},
  ], [{text:'GitHub',callback_data:'git:check'}]];
  if (ENV.AGY_SETUP_URL) rows.unshift([{text:t('Open checklist'), web_app:{url:ENV.AGY_SETUP_URL}}]);
  const text = escapeHtml(readinessText(setupStatus())) + (active ? `\n\n${next.text}` : '');
  return tgSend(OWNER_ID, 0, text, {parse_mode:'HTML', reply_markup:{inline_keyboard:rows}});
}

// Only the latest keyboard in this worker may advance setup. Old messages
// (including pre-restart login buttons) can only refresh the screen.
let onboardingButtons = new Map();
function onboardingPayload() {
  const payload = onboardingScreen();
  const nonce = randomBytes(8).toString('hex');
  onboardingButtons = new Map();
  for (const button of payload.reply_markup.inline_keyboard.flat()) {
    const action = button.callback_data;
    button.callback_data = `${action}:${nonce}`;
    onboardingButtons.set(button.callback_data, action);
  }
  return payload;
}

function clientLaunchFailure(stderr) {
  if (/quota|rate.?limit|usage limit|429/i.test(stderr)) return t('Request limit reached. Try again later.');
  if (/subscription|billing|payment|credit|402/i.test(stderr)) return t('Check your subscription and balance with the provider.');
  if (/auth|log.?in|sign.?in|token|api.?key|401|403/i.test(stderr)) return t('Check your sign-in and access rights via /onboarding.');
  return t('Could not start the agent. Check your sign-in, subscription and limits, or contact the administrator.');
}

function onboardingScreen() {
  const { step, agentId, paid } = state.onboarding;
  if (step === 'subscription') return {
    text: t('<b>Let\'s set up your first agent.</b> Everything happens here, in this private chat.\n\nDo you have a paid subscription to Claude Code, Codex or another agent?'),
    reply_markup: { inline_keyboard: [[
      { text: t('Yes, I have a subscription'), callback_data: 'ob:paid' },
      { text: t('No, I want to try it for free'), callback_data: 'ob:free' },
    ]] },
  };
  if (step === 'pick') return {
    text: t('<b>{heading}</b>\n\nAntigravity (agy): installed once on the server; Google sign-in by link and code right here.\nClaude Code: <code>npm install -g @anthropic-ai/claude-code</code>, subscription via setup-token.\nCodex CLI: <code>npm install -g @openai/codex</code>, browser sign-in and code right here.\nGemini CLI: <code>npm install -g @google/gemini-cli</code>, sign-in via Google or an API key.\n\nThe CLI is installed once on the server for everyone; nothing needs to be downloaded on your phone. Pick an agent:', { heading: paid ? t('Pick the agent you have a subscription for') : t('Start with Antigravity: you can try it for free (limits and availability depend on the account).') }),
    reply_markup: { inline_keyboard: ONBOARD_AGENTS.map((id) => [{
      text: `${registry.getExact(id).name}${registry.getExact(id).resolvedBin ? t(' (installed)') : t(' (needs installation)')}`,
      callback_data: `ob:agent:${id}`,
    }]) },
  };
  const agent = registry.getExact(agentId);
  const key = ONBOARD_KEYS[agentId];
  if (step === 'token') return {
    text: t('<b>Send only {key}</b> as a separate message in this private chat.\nI will delete the message first and only then save the value to a private file of your server account. Telegram is not a secret store: deleting a message in the chat does not guarantee it is deleted from Telegram\'s infrastructure. Do not send your password, 2FA codes or the bot token.', { key }),
    reply_markup: { inline_keyboard: [[{ text: t('Back'), callback_data: 'ob:back' }]] },
  };
  if (step === 'device') return {
    text: t('Waiting for Codex confirmation in the browser. The link and one-time code will arrive in a separate message from the CLI. If they do not arrive, press "Cancel" and try again.'),
    reply_markup: { inline_keyboard: [[{ text: t('Cancel sign-in'), callback_data: 'ob:cancel' }]] },
  };
  if (step === 'agy_launch') return {
    text: t('Starting Antigravity Google sign-in. Wait for the link from the CLI; it is single-use and tied to this attempt.'),
    reply_markup: { inline_keyboard: [[{ text: t('Cancel sign-in'), callback_data: 'ob:cancel' }]] },
  };
  if (step === 'agy_code' || step === 'agy_wait') return {
    text: step === 'agy_code'
      ? t('Open the link that was sent. If the browser returned an authorization code (or a URL with code=), send it here in a single message: I will delete it before passing it to the CLI. Telegram may keep deleted messages; do not send your password or a 2FA code.')
      : t('The code was passed to the CLI. When the sign-in finishes in the browser, press "Check sign-in".'),
    reply_markup: { inline_keyboard: [
      [{ text: t('Check sign-in'), callback_data: 'ob:agy_verify' }],
      [{ text: t('Cancel sign-in'), callback_data: 'ob:cancel' }],
    ] },
  };
  const instructions = {
    agy: t('Antigravity is available for free within the account limits. Press "Sign in with Google", open the link issued by the CLI and, if needed, send the return code here. The bot will delete the code before passing it to the CLI.'),
    claude: t('If you have a Claude subscription, create a setup-token with Claude Code on your own device and send it below. Do not send your password or a confirmation code here.'),
    codex: t('Connect your Codex subscription yourself: the bot will show the link and one-time code issued by the CLI. Open the link in a browser, enter the code and come back here.'),
    gemini: t('If you have a Gemini API key, send it below. There is no verified browser Google sign-in flow without server access yet.'),
  };
  return {
    text: t('<b>{name}</b>\n\n{instruction}\n\n{cli}\nThe check only confirms a local sign-in or the presence of a key. The service will verify the subscription and limits on the first task.', { name: agent.name, instruction: instructions[agentId], cli: agent.resolvedBin ? t('The CLI was found on the server.') : t('The CLI is not installed for your account yet. Ask the administrator to install it and press "Check".') }),
    reply_markup: { inline_keyboard: [
      ...(key ? [[{ text: t('Enter {key}', { key }), callback_data: 'ob:token' }]] : []),
      ...(agentId === 'agy' ? [[{ text: t('Sign in with Google'), callback_data: 'ob:agy' }]] : []),
      ...(agentId === 'codex' ? [[{ text: t('Sign in via browser and code'), callback_data: 'ob:device' }]] : []),
      [{ text: t('Check and start'), callback_data: 'ob:ready' }],
      [{ text: t('Pick another agent'), callback_data: 'ob:pick' }],
    ] },
  };
}

function saveOnboardingCredential(key, value) {
  const credentialPath = path.join(DATA_DIR, 'credentials.env');
  const existing = loadEnv(credentialPath);
  existing[key] = value;
  const tmp = `${credentialPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, Object.entries(existing).filter(([name]) => Object.values(ONBOARD_KEYS).includes(name))
      .map(([name, secret]) => `${name}=${secret}`).join('\n') + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, credentialPath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function splitText(text, maxLen = 3600) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n\n', maxLen);
    if (cut < maxLen * 0.4) cut = rest.lastIndexOf('\n', maxLen);
    if (cut < maxLen * 0.4) cut = maxLen;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) chunks.push(rest);
  return chunks;
}

// The "Listen" button appears only when some speech engine can answer it (Fish or local Piper).
let listenSvc = null;
const copyStore = createCopyStore({ listen: () => Boolean(listenSvc?.available(listenVoice())) });

// Voice for "Listen" and voice replies: the owner's choice (/voice), else Fish when configured, else the local Russian voice.
const listenVoice = () => (isListenVoice(state.listenVoice) && listenSvc?.available(state.listenVoice) ? state.listenVoice : fish ? 'fish' : 'dmitri');
const voiceReplyOn = (chatId, threadId) => state.voiceReply?.[makeCtxKey(chatId, threadId)] === true;

// Speaks `text` into the chat as a voice message. Never throws: the user sees a short notice instead.
async function speakInto(chatId, threadId, text, replyTo) {
  const typing = setInterval(() => tg('sendChatAction', { chat_id: chatId, ...threadExtra(threadId), action: 'record_voice' }, { priority: 'typing' }).catch(() => {}), 4500);
  tg('sendChatAction', { chat_id: chatId, ...threadExtra(threadId), action: 'record_voice' }, { priority: 'typing' }).catch(() => {});
  try {
    const note = await listenSvc.voiceNote(text, listenVoice());
    await tgSendVoice(chatId, threadId, note.audio, { seconds: note.seconds, replyTo });
    if (note.truncated) await tgSend(chatId, threadId, t('🔊 The reply is long: only the first part was voiced.')).catch(() => {});
  } catch (err) {
    console.error(JSON.stringify({ event: 'voice.listen_failed', status: err?.status, error: String(err?.message || err).slice(0, 120) }));
    await tgSend(chatId, threadId, err?.status === 429 ? t('🔊 Too many voice requests at once. Try again in a moment.') : t('🔊 Could not voice this reply.')).catch(() => {});
  } finally { clearInterval(typing); }
}

// rawText: Markdown, or a list of ready messages (foldReply).
// spokenText: what "Listen" reads when it is not the whole copied text.
// A block meant for copying goes as a classic <pre> message of its own, under its label (copy-blocks.mjs).
async function sendFormatted(chatId, threadId, rawText, replyMarkup = undefined, replyToMsgId = null, copyText = '', spokenText = '') {
  replyMarkup = copyText ? copyStore.withCopy(replyMarkup, copyText, spokenText) : replyMarkup;
  const folded = Array.isArray(rawText);
  // Masked before cutting: a secret split between two messages would pass the check of each of them.
  const source = maskSecrets(folded ? rawText : [rawText.trim() || t('(empty reply)')]);
  const chunks = [];
  for (const { copy, text, label } of source.flatMap(splitCopyBlocks)) {
    if (!copy) chunks.push(...(folded ? [text] : splitText(text, 12000)).map((part) => ({ text: part })));
    else chunks.push(...cutByLines(text).map((part, i) => ({ text: part, copy: true, label: i ? '' : label })));
  }
  const sentIds = [];
  for (let i = 0; i < chunks.length; i++) {
    const { text: chunk, copy, label } = chunks[i];
    const reply = i === 0 && replyToMsgId
      ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {};
    const markup = i === chunks.length - 1 && replyMarkup ? { reply_markup: replyMarkup } : {};
    if (copy) {
      let sent;
      try {
        sent = await tgSend(chatId, threadId, `${label ? `${formatMarkdownToHtml(label)}\n` : ''}<pre>${escapeHtml(chunk)}</pre>`, { parse_mode: 'HTML', ...reply, ...markup });
      } catch {
        sent = await tgSend(chatId, threadId, `${label ? `${label}\n\n` : ''}${chunk}`, { disable_web_page_preview: true, ...reply, ...markup });
      }
      if (sent?.message_id) sentIds.push(sent.message_id);
      continue;
    }
    try {
      const sent = await tg('sendRichMessage', {
        chat_id: chatId,
        ...threadExtra(threadId),
        rich_message: { markdown: escapeRichDollars(chunk) },
        ...reply,
        ...markup,
      });
      if (sent?.message_id) sentIds.push(sent.message_id);
    } catch {
      const fallbackChunks = splitText(folded ? unfold(chunk) : chunk, 3600);
      for (let j = 0; j < fallbackChunks.length; j++) {
        const part = fallbackChunks[j];
        const extra = {
          ...(j === 0 ? reply : {}),
          ...(j === fallbackChunks.length - 1 ? markup : {}),
        };
        let sent;
        try {
          sent = await tgSend(chatId, threadId, formatMarkdownToHtml(part), {
            parse_mode: 'HTML', disable_web_page_preview: true, ...extra,
          });
        } catch {
          sent = await tgSend(chatId, threadId, part, { disable_web_page_preview: true, ...extra });
        }
        if (sent?.message_id) sentIds.push(sent.message_id);
      }
    }
  }
  return sentIds;
}

let lastTmpCleanup = 0;
function cleanupOldTmp() {
  if (Date.now() - lastTmpCleanup < 10 * 60 * 1000) return;
  lastTmpCleanup = Date.now();
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  try {
    for (const f of fs.readdirSync(TMP_DIR)) {
      const p = path.join(TMP_DIR, f);
      if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
    }
  } catch {}
}

const TELEGRAM_BOT_DOWNLOAD_LIMIT = 20 * 1024 * 1024;

function telegramVideo(m) {
  if (m?.video) return { media: m.video, ext: '.mp4' };
  if (m?.video_note) return { media: m.video_note, ext: '.mp4' };
  if (m?.animation) return { media: m.animation, ext: '.mp4' };
  return null;
}

function fileSizeMb(bytes) {
  return Math.round((Number(bytes) || 0) / 1_048_576);
}

async function downloadTelegramFile(fileId, fallbackExt = '.bin', customName = '', forceExt = false) {
  cleanupOldTmp();
  const info = await tg('getFile', { file_id: fileId });
  const remotePath = info.file_path;
  const ext = forceExt ? fallbackExt : path.extname(remotePath) || fallbackExt;
  const safeBase = customName
    ? customName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60)
    : `tg_${Date.now()}_${randomBytes(6).toString('hex')}${ext}`;
  const localName = customName ? `${Date.now()}_${safeBase}` : safeBase;
  const localPath = path.join(TMP_DIR, localName);

  if (WORKER_MODE) {
    const encoded = await gatewayCall('downloadFile', { file_path: remotePath });
    await fs.promises.writeFile(localPath, Buffer.from(encoded, 'base64'), { mode: 0o600 });
  } else {
    const res = await fetch(`${FILE_BASE}/${remotePath}`);
    if (!res.ok) throw new Error(`File download failed: ${res.status}`);
    await fs.promises.writeFile(localPath, Buffer.from(await res.arrayBuffer()), { mode: 0o600 });
  }
  return localPath;
}

function recordUsage(convId, usage) {
  if (!usage) return;
  const day = new Date().toISOString().slice(0, 10);
  const add = (bucket) => {
    bucket.turns = (bucket.turns || 0) + 1;
    bucket.input = (bucket.input || 0) + (usage.input || 0);
    bucket.output = (bucket.output || 0) + (usage.output || 0);
    bucket.thinking = (bucket.thinking || 0) + (usage.thinking || 0);
    bucket.cacheRead = (bucket.cacheRead || 0) + (usage.cacheRead || 0);
    bucket.total = (bucket.total || 0) + (usage.total || ((usage.input || 0) + (usage.output || 0)));
    bucket.costUsd = (bucket.costUsd || 0) + (usage.costUsd || 0);
    bucket.updatedAt = Date.now();
  };

  if (!state.usage.byDay[day]) state.usage.byDay[day] = {};
  add(state.usage.byDay[day]);

  if (convId) {
    if (!state.usage.byConv[convId]) state.usage.byConv[convId] = {};
    add(state.usage.byConv[convId]);
  }

  const days = Object.keys(state.usage.byDay).sort();
  while (days.length > 30) delete state.usage.byDay[days.shift()];
  const convKeys = Object.entries(state.usage.byConv)
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  if (convKeys.length > 50) {
    state.usage.byConv = Object.fromEntries(convKeys.slice(0, 50));
  }
  saveState(state);
}

let autoTitler = null; // set up with the voice services below
function recordConversation(ctx, convId, titlePreview, updateActive = true, projectKeyOverride = null, agentIdOverride = null, workdir = null, message = null) {
  if (!convId) return;
  if (updateActive) setCtxConv(ctx, convId);
  const pKey = projectKeyOverride || ctx.projectKey;
  const aId = agentIdOverride || ctx.agentId;
  const sk = `${pKey}:${aId}`;
  if (!state.history[sk]) state.history[sk] = [];
  const existing = state.history[sk].find((c) => c.id === convId);
  if (existing) {
    existing.updatedAt = Date.now();
    if (workdir) existing.workdir = workdir;
  } else {
    state.history[sk].unshift({
      id: convId, workdir,
      title: (titlePreview || t('Chat')).replace(/\s+/g, ' ').trim().slice(0, 50),
      updatedAt: Date.now(),
    });
  }
  state.history[sk] = state.history[sk]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 20);
  saveState(state);
  // Titles are written by a cloud model: private conversations are never sent to it.
  if (message?.text && !privacy.isPrivate(pKey) && !privacy.isPrivateAgent(aId)) autoTitler?.note(convId, message.text, message.id, !existing);
}

function recordMsgRoutes(chatId, msgIds, convId, projectKey, agentId, workdir = null, jobKey = null) {
  if ((!convId && !jobKey) || !Array.isArray(msgIds) || msgIds.length === 0) return;
  if (!state.msgRoutes) state.msgRoutes = {};
  const ts = Date.now();
  for (const mid of msgIds) {
    if (!mid) continue;
    state.msgRoutes[`${chatId}:${mid}`] = { convId, projectKey, agentId, workdir, jobKey, ts };
  }
  const keys = Object.keys(state.msgRoutes);
  if (keys.length > 500) {
    const kept = Object.entries(state.msgRoutes)
      .sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0))
      .slice(0, 400);
    state.msgRoutes = Object.fromEntries(kept);
  }
  saveState(state);
}

function getMsgRoute(chatId, msgId) {
  if (!msgId || !state.msgRoutes) return null;
  return state.msgRoutes[`${chatId}:${msgId}`] || null;
}

// The bot message the owner replied to (or the part they quoted): the most precise subject of a short owner
// decision such as "don't touch it" (src/orchestra/project-card.mjs). Only this bot's messages, never the topic root.
function ownerQuoteOf(msg, ctx) {
  const reply = msg?.reply_to_message;
  if (!reply?.from?.is_bot || (ctx.isTopic && reply.message_id === ctx.threadId)) return undefined;
  // Another bot in the group must not write the subject of the owner's decision.
  const ours = BOT_ID ? reply.from.id === BOT_ID : msg.chat.type === 'private' || Boolean(getMsgRoute(msg.chat.id, reply.message_id));
  if (!ours) return undefined;
  const text = msg.quote?.text || reply.text || reply.caption;
  return typeof text === 'string' && text.trim() ? text.slice(-600) : undefined;
}

// ---- The owner's own words (orchestra/owner-words.mjs): only these can confirm a request by word ----
// Recorded here, at the inbound boundary, apart from the prompt, which also carries files and other people's text.
const saidAt = msg => Math.min(Date.now(), msg.date ? msg.date * 1000 + 1000 : Date.now());
const QUOTED_BLOCKS = new Set(['pre', 'pullquote', 'blockquote', 'block_quotation', 'expandable_blockquote', 'expandable_block_quotation', 'details', 'table']);
const ownTextOf = msg => msg.rich_message ? richBlocksPlain((msg.rich_message.blocks || []).filter(b => !QUOTED_BLOCKS.has(b?.type))) : ownText(msg);
const withoutCommand = text => text.replace(/^(?:\/(?:bg|p|steer)(?:@\w+)?(?=\s|$)|>>)\s*/i, '');
function ownerSays(msg, ctx, text = withoutCommand(ownTextOf(msg))) {
  const word = ownerWord(msg.message_id, text, 'text', { at: saidAt(msg), ...answered(msg, ctx) });
  return word ? { ownerWords: [word] } : {};
}
// The message of the bot he answered. In a topic every message "replies" to the topic itself.
function answered(msg, ctx) {
  const to = msg.reply_to_message;
  if (!to?.message_id || ctx.isTopic && to.message_id === ctx.threadId) return {};
  const replyText = to.from?.is_bot ? to.text || to.caption || richBlocksPlain(to.rich_message?.blocks || []) : '';
  return { replyTo: to.message_id, replyText };
}
// A voice note of the owner: its words are known once it is transcribed, its caption at once.
const ownerVoiceNote = (msg, ctx) => msg.voice ? { ownerVoice: { id: msg.message_id, at: saidAt(msg), ...answered(msg, ctx) }, ...ownerSays(msg, ctx) } : {};
function heardOwner(task, transcript) {
  if (!task.ownerVoice || !transcript) return;
  const word = ownerWord(task.ownerVoice.id, transcript, 'voice', task.ownerVoice);
  if (!word) return;
  task.ownerWords = [...(task.ownerWords || []).filter(w => w.id !== word.id || w.via !== 'voice'), word];
  orchestra.words?.ownerSaid([word]);
}

// A leader that listens to the audio itself leaves the bot without the words of a voice note. They are recognized only
// when a decision needs them (route.hear), or at once while a delegation is open, so that "enough" closes it.
function hearOwner(route, task, agent, projectKey) {
  if (!route.ownerAsked || !task.ownerVoice || !task.audioPath || task.ownerWords?.some(w => w.via === 'voice')) return;
  const allowed = () => !privacy.isPrivateAgent(agent.id) && privacy.check({ project: projectKey, agent: agent.id }).ok;
  if (!allowed()) return;
  let heard;
  route.hear = () => heard ||= recognizeTelegramAudio(task, task.audioPath, { allowed }).then(({ transcript }) => {
    heardOwner(task, transcript);
    route.ownerWords = [...route.ownerWords, ...(task.ownerWords || []).filter(w => w.via === 'voice')];
  }).catch(() => {});
  if (orchestra.words?.active()) void route.hear();
}

function resolveReplyTaskOpts(msg, ctx) {
  const replyId = msg?.reply_to_message?.message_id;
  if (!replyId) return null;
  // In Telegram forum topics, normal topic messages carry reply_to_message.message_id === threadId
  if (ctx.isTopic && replyId === ctx.threadId) return null;
  const route = getMsgRoute(ctx.chatId, replyId);
  if (!route) return null;
  const live = route.jobKey ? activeJobs.get(route.jobKey) || startingJobs.get(route.jobKey) : null;
  if (live && live.chatId === ctx.chatId && live.statusMsgId === replyId) {
    return {
      jobKeyOverride: live.jobKey,
      ...(live.convId ? { explicitConvId: live.convId } : {}),
      projectKeyOverride: live.projectKey,
      agentIdOverride: live.agentId,
      workdirOverride: live.cwd,
      parallelInTopic: Boolean(live.parallelInTopic),
      preserveMainConv: Boolean(live.parallelInTopic),
      replyToMsgId: msg.message_id,
    };
  }
  if (!route.convId) return null;

  const targetProject = (clientMode() || route.projectKey === '_root' || fs.existsSync(path.join(PROJECTS_DIR, route.projectKey)))
    ? route.projectKey
    : ctx.projectKey;
  const targetAgent = registry.getExact(route.agentId) ? route.agentId : ctx.agentId;

  const liveSession = [...activeJobs.values()].find((job) =>
    job.chatId === ctx.chatId && job.threadId === ctx.threadId &&
    job.convId === route.convId && job.projectKey === targetProject &&
    job.agentId === targetAgent && (!route.workdir || job.cwd === route.workdir));
  if (liveSession) {
    return {
      jobKeyOverride: liveSession.jobKey,
      explicitConvId: route.convId,
      projectKeyOverride: targetProject,
      agentIdOverride: targetAgent,
      workdirOverride: liveSession.cwd,
      parallelInTopic: Boolean(liveSession.parallelInTopic),
      preserveMainConv: Boolean(liveSession.parallelInTopic),
      replyToMsgId: msg.message_id,
    };
  }
  // A reply to the current conversation can use normal routing only in the same workspace.
  if (route.convId === ctx.convId && targetProject === ctx.projectKey && targetAgent === ctx.agentId &&
      (!route.workdir || route.workdir === getCtxWorkdir(ctx))) {
    return null;
  }

  return {
    jobKeyOverride: `sess:${ctx.chatId}:${ctx.threadId}:${route.convId}`,
    explicitConvId: route.convId,
    projectKeyOverride: targetProject,
    agentIdOverride: targetAgent,
    ...(route.workdir ? { workdirOverride: route.workdir } : {}),
    parallelInTopic: true,
    preserveMainConv: true,
    replyToMsgId: msg.message_id,
  };
}

// --- Inbox: one screen of what needs the owner, what runs and what is ready (inbox.mjs) ---
// The CLI's own questions and permission requests as buttons (prompt-card.mjs).
const promptDesk = createPromptDesk({ owner: OWNER_ID, tg, send: tgSend });
// Session names (session-title.mjs). A name read from the log replaces the stored service text for good.
const sessionTitles = createSessionTitles({ requests: (id) => readRequests(DATA_DIR, id), dateLabel: (at) => clockText(at, QUOTA_TZ) });
function sessionName(item) {
  const { title, derived } = sessionTitles.resolve(item);
  if (derived && item.title !== title) { item.title = title; saveState(state); }
  return title;
}
// What waits and why, for the "Now" screens of Telegram and the Mini App (now.mjs).
const nowClock = (at) => clockText(at, QUOTA_TZ);
const nowWaiting = () => waitingTasks({
  orchestra: state.orchestra || {}, limits: sortEntries(waitingEntries(state)), queues, maxHeavy: defaultMaxHeavy(), remoteHeavy: remoteHosts.heavyBusy(), clock: nowClock, accountOf: limitAccount,
  visible: (key) => key === '_root' || listProjects().includes(key),
  disk: [...startingJobs.values()].filter((j) => j.waitsForDisk).map((j) => ({ project: j.projectKey, agent: j.agentId, title: j.task?.displayTitle || j.task?.prompt, reason: j.latestAction, conv: j.task?.explicitConvId || null, chatId: j.chatId })),
});
const nowShift = () => (orchestra.enabled() ? shiftNote(orchestra.autonomy.shiftView(), orchestra.autonomy.shift.tz()) : '');
const inbox = createInbox({
  shift: () => nowShift(),
  prompts: () => promptDesk.list(),
  state, owner: OWNER_ID, save: () => saveState(state), label: (key) => getProjectLabel(key),
  jobs: () => [...activeJobs.values(), ...[...startingJobs.values()].filter((j) => !j.waitsForDisk)].map((j) => ({
    jobKey: j.jobKey, convId: j.convId || j.task?.explicitConvId || null, projectKey: j.projectKey, agentId: j.agentId, chatId: j.chatId, threadId: j.threadId,
    startedAt: j.startedAt, title: j.task?.displayTitle || '', action: j.latestAction || '', account: limitAccount(j.agentId, j.subscription), queued: (queues.get(j.jobKey) || []).length,
    leader: Boolean(j.task?.orchestra?.leader), hidden: Boolean(j.task?.orchestra?.heartbeat),
  })),
  approvals: () => (orchestra.enabled() ? orchestra.approvals.pending() : []),
  limits: () => waitingEntries(state),
  waiting: () => nowWaiting().filter((x) => !['limit', 'turn'].includes(x.kind)),
  pauses: () => Object.values(quotaPauses(state)).filter((p) => p.status === 'waiting' && p.autoAt == null),
  resetText: (list) => { const at = list.map((e) => e.until).filter((x) => x > 0); return at.length ? formatOwnerReset(Math.min(...at), QUOTA_TZ) : ''; },
  // A topic is named by the owner; a private-chat session gets its (auto) title from the history.
  title: (x) => {
    if (x.leader || (x.convId && x.convId === state.orchestra?.convId)) return t('Orchestrator');
    const topic = isTopicCtx(x.threadId) ? state.contexts[makeCtxKey(x.chatId, x.threadId)]?.title : '';
    const known = x.convId && (state.history[`${x.projectKey}:${x.agentId}`] || []).find((c) => c.id === x.convId);
    return topic || (known ? sessionName(known) : isNoiseTitle(x.title) ? '' : x.title);
  },
  alive: (x) => !isTopicCtx(x.threadId) || Boolean(state.contexts[makeCtxKey(x.chatId, x.threadId)]),
});
// A finished run enters the inbox when its answer is for the owner: a delegated worker reports to the orchestrator instead.
function noteResult(task, result) {
  const meta = task.orchestra;
  if (meta && (meta.replyTo === 'orchestrator' || meta.callId || meta.meeting || meta.voice)) return;
  if (state.loops[task.jobKey] && result.kind !== 'failed') return; // the loop goes on by itself
  inbox.record({ jobKey: task.jobKey, chatId: task.chatId, threadId: task.threadId, title: task.displayTitle || task.prompt || '', ...result });
}
setInterval(() => {
  if (!drainingForRestart) inbox.refresh((message_id, p) => tg('editMessageText', { chat_id: OWNER_ID, message_id, text: p.text, parse_mode: 'HTML',
    disable_web_page_preview: true, reply_markup: p.reply_markup }, { priority: 'status', key: 'inbox' })).catch((err) => console.error('Inbox refresh:', err.message));
}, 5000).unref();

// --- Proof card: a finished coding task is shown as facts from git and exit codes (proof-card.mjs) ---
const proofs = createProofCards({ state, save: () => saveState(state) });
const wantsProof = (task) => !(task.orchestra?.leader || task.orchestra?.voice || task.orchestra?.shortcutId || task.orchestra?.callId || state.loops[task.jobKey]);
async function sendProofCard(chatId, threadId, card, replyToMsgId, copyText, rows = []) {
  const extra = { disable_web_page_preview: true, reply_markup: copyStore.withCopy({ inline_keyboard: [...card.reply_markup.inline_keyboard, ...rows] }, copyText),
    ...(replyToMsgId ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {}) };
  const sent = await tgSend(chatId, threadId, card.text, { parse_mode: 'HTML', ...extra }).catch(() => tgSend(chatId, threadId, card.plain, extra));
  proofs.sent(card.id, sent?.message_id);
  return sent?.message_id ? [sent.message_id] : [];
}

// --- Parallel Jobs & Queues ---
let jobSeq = Date.now();
let taskSeq = Date.now();
const activeJobs = new Map(); // jobKey -> job object
const liveTranscript = createLiveTranscript(); // the running turn of each job, for the Mini App
const startingJobs = new Map(); // jobKey -> { task, jobId } until the CLI is spawned
// Heavy delegated and shift runs on this server (ORBIT_MAX_HEAVY); runs on other hosts have their own limit.
const heavySlots = createHeavySlots({ limit: () => defaultMaxHeavy(), live: key => activeJobs.has(key) || startingJobs.has(key) });
const queues = new Map();     // jobKey -> task[]
const loopTimers = new Map();
let runningJobs = 0;
let drainingForRestart = false;
const voiceQueue = createVoiceQueue({jobs:()=>state.jobs,queue:getQueue,persist:persistJob});
async function sendRichPost(method,body) {
  body = maskSecrets(body);
  if (WORKER_MODE || !(body.cover || body.uploads)) return tg(method,body);
  const response = await withRetry(async () => (await fetch(`${API_BASE}/${method}`,{
    method:'POST',body:richForm(body),signal:AbortSignal.timeout(body.uploads ? 180000 : 60000),
  })).json());
  if (!response.ok) throw Error(response.description || t('Rich Message error'));
  return response.result;
}
let voiceSigningKey;
const posts = {
  preview:(args,route)=>preparePost(args,{route,channel:ENV.TELEGRAM_POST_CHANNEL,root:PROJECTS_DIR,dir:DATA_DIR,owner:OWNER_ID,send:sendRichPost,canPublish:!WORKER_MODE || ADMIN_MODE}),
  async publish(record) {
    if (!WORKER_MODE) {
      const {method,body} = approvedPost(record,OWNER_ID,state.orchestra.generation,DATA_DIR,ENV.TELEGRAM_POST_CHANNEL);
      return sendRichPost(method,body);
    }
    const signature = record.approvalMethod === 'voice' && voiceSigningKey ? signVoicePost(record,voiceSigningKey) : undefined;
    const response = await gatewayCall('publishApprovedPost',{id:record.id,signature});
    if (!response.ok) throw Error(t('Publishing error'));
    return response.result;
  },
};
// ---- Subscription accounting (usage-*.mjs): a ledger line per Claude run, calibrated window capacity, task profiles ----
// USAGE_LEDGER=0 stops writing; USAGE_PLAN=off|advise|enforce (default advise) decides what a delegate does with the forecast.
const USAGE_LEDGER_ON = ENV.USAGE_LEDGER !== '0';
const USAGE_PLAN = ['off', 'enforce'].includes(ENV.USAGE_PLAN) ? ENV.USAGE_PLAN : 'advise';
// LIMIT_CHANGES: more moments (ISO dates, comma-separated) at which the plan or its limits changed, besides the known promotions.
const limitChanges = [...LIMIT_CHANGES, ...(ENV.LIMIT_CHANGES || '').split(',').map((s) => Date.parse(s.trim())).filter(Number.isFinite)];
const usageLedger = createLedger(ledgerPath(DATA_DIR));
// Which readings speak for "the subscription". With a reserve account the newest reading of all may be the reserve's (it
// is read too), so the account is named: the ordinary one, or where new tasks go now.
const spareAccount = () => (claudePool.reserveId() && !hasCcSwitchRoute() ? claudePool.reserveId() : null);
const ordinaryAccount = () => claudePool.freeSub() || claudePool.limitFor({}).subId;
const readingOf = (id) => usageFor(state, id) || { sub: id };
const usageService = createUsageService({ ledger: usageLedger,
  getUsage: () => (spareAccount() ? readingOf(claudePool.manual().tasks ? spareAccount() : ordinaryAccount()) : limitStore(state).usage || null),
  getAccounts: () => (claudePool.multi ? claudePool.enabled.map((s) => ({ sub: s.id, usage: usageFor(state, s.id) })) : []), calOpts: { limitChanges } });
// The report and the orchestrator's window line always show the ordinary account; the reserve is named apart.
const ordinaryUsageService = () => (spareAccount() ? { ...usageService, getUsage: () => readingOf(ordinaryAccount()) } : usageService);
// The figures of the usage page for accounts with an interactive login; the others keep what their runs report.
const usageLogins = createUsageLogins({
  // The reserve is read too (no tokens spent): the owner sees what is left before pressing its button.
  subs: claudePool.subs.filter((s) => claudePool.enabled.includes(s) || s.id === claudePool.reserveId()), homeDir: HOME,
  ambientToken: () => Boolean(agentEnv({}, 'claude').CLAUDE_CODE_OAUTH_TOKEN) || hasCcSwitchRoute(),
  weekReset: (id) => (usageFor(state, id) || readingFromLedger(usageLedger.records(), id))?.week?.resetsAt ?? null,
  record: (id, rateLimit, at) => { recordLimitUsage(state, rateLimit, at, id); saveState(state); },
});
try { usageLedger.compact(); } catch {}
// The weekly window of Codex: asked from its CLI, else the last local reading. Not on client installs, as in /usage.
const codexMeter = createCodexMeter({
  ask: () => (CLIENT ? null : askCodexLimits({ bin: findBinary(ENV.CODEX_BIN || 'codex'), env: agentEnv({}, 'codex'), cwd: os.tmpdir() })),
  fallback: () => (CLIENT ? null : readCodexUsage(ENV.CODEX_HOME || path.join(HOME, '.codex'))),
});
// The quota of Antigravity: before and after each of its runs, and once an hour.
const agyBin = () => (CLIENT ? null : findBinary(ENV.AGY_BIN || 'agy'));
const agyMeter = createAgyMeter({ ask: () => askAgyUsage({ bin: agyBin(), env: agentEnv({}, 'agy'), cwd: os.tmpdir() }) });
const meterOf = (agentId) => (agentId === 'codex' ? codexMeter : agentId === 'agy' ? agyMeter : null);
async function journalAgyLimits() {
  if (!USAGE_LEDGER_ON || !agyBin()) return;
  const line = agyLimitsLine(await agyMeter.read());
  if (line) usageLedger.append(line);
}
setTimeout(() => void journalAgyLimits().catch(() => {}), 30_000).unref();
setInterval(() => void journalAgyLimits().catch(() => {}), 55 * 60_000).unref();
// Runs whose line waits for the window reading. An exit writes them without it.
const unwritten = new Set();
process.on('exit', () => { for (const line of unwritten) recordRun(line); });
// One line per finished run of any agent; numbers and ids only.
function recordRun(rec) {
  try { usageLedger.append(buildRecord(rec)); } catch (err) { console.error('Usage ledger:', err.message); }
}
// hidden(project): projects the reader may not know by name (a cloud orchestrator and a sealed project).
async function weekUsageText({ hidden } = {}) {
  await usageLogins.refresh();
  const snap = usageSnapshot(ordinaryUsageService());
  const week = (wins) => wins.seven_day || null;
  const claude = snap.accounts.length ? snap.accounts.map((a) => ({ name: `Claude ${a.sub}`, week: week(a.wins) })) : [{ name: 'Claude', week: week(snap.wins) }];
  const codex = CLIENT ? null : await codexMeter.read();
  const fresh = (w, at) => (w ? { ...w, stale: !isCurrentUsage(w, Date.now(), at) } : null);
  const agy = agyBin() ? agyMeter.peek() : undefined;
  const accounts = [...claude, ...(codex?.week ? [{ name: 'Codex', week: fresh(codex.week, codex.at) }] : []),
    ...(agy === undefined ? [] : [{ name: 'Antigravity', groups: (agy?.groups || []).map((g) => ({ name: g.name, week: fresh(g.week, agy.at) })) }])];
  return weekText(weekSnapshot({ records: usageLedger.all(), accounts, hidden, shared: outcomeRows(state.orchestra) }), { tz: QUOTA_TZ });
}
const usageWorkLabel = (g) => {
  if (!g.session) return null;
  for (const list of Object.values(state.history || {})) { const hit = list.find((c) => c.id === g.session); if (hit?.title) return `${hit.title} · ${g.project || ''}`.trim(); }
  return null;
};
const usageHooks = {
  mode: USAGE_PLAN,
  line: () => {
    usageLogins.refresh();
    try {
      const others = CLIENT ? '' : otherLimitsLine({ codex: codexMeter.peek(), agy: agyMeter.peek(), tz: QUOTA_TZ,
        shown: { codex: Boolean(findBinary(ENV.CODEX_BIN || 'codex')), agy: Boolean(agyBin()) } });
      const line = [usageContextLine(usageSnapshot(ordinaryUsageService()), { tz: QUOTA_TZ }), others].filter(Boolean).join('\n');
      const spare = claudePool.manual().tasks && spareAccount();
      return spare ? [line, t('New tasks are switched to the reserve. {line}', { line: limitText(spare) })].filter(Boolean).join('\n') : line;
    } catch { return ''; }
  },
  // What is left of the week, as a fraction: the best of the accounts ordinary work may use; null when a reading is missing.
  // Use only grows inside a window, so an old reading still says "at most this much" until its reset.
  weekLeft: () => {
    usageLogins.refresh();
    const left = (w) => (Number.isFinite(w?.used) && w.resetsAt > Date.now() ? Math.max(0, 1 - w.used) : null);
    const claude = claudePool.enabled.map((s) => (claudePool.exhaustedUntil(s.id) ? 0 : left((usageFor(state, claudePool.multi ? s.id : null) || usageFor(state, s.id))?.week)));
    return { claude: claude.length && claude.every(Number.isFinite) ? Math.max(...claude) : null, codex: CLIENT ? null : left(codexMeter.peek()?.week) };
  },
  // { type, family } -> forecast (never throws); the delegate tool decides what to do with it
  forecast: (task) => { try { return { f: usageService.forecast(task), text: null }; } catch { return null; } },
  plan: (tasks) => { try { return usageService.plan(tasks); } catch { return null; } },
  // The limit queue (paused sessions) goes first: deferred tasks wait while it still has sessions to bring back.
  hold: (now) => { const q = limitStore(state); return waitingEntries(state).some((e) => !keptEntry(e)) ? Math.max(q.nextWaveAt || 0, now + 5 * 60_000) : 0; },
  get waveCfg() { return { waveSize: LIMIT_CFG.waveSize, wavePauseMs: LIMIT_CFG.wavePauseMs }; },
  deferred: () => waitingDeferred(state.orchestra || {}),
  describe: (f) => forecastText(f, { tz: QUOTA_TZ }),
  classify: (text, project) => classifyTask('', project, text),
  week: weekUsageText,
  outcomes: (marks) => { if (USAGE_LEDGER_ON) for (const m of marks) usageLedger.append(outcomeLine({ ...m, by: 'backlog' })); },
  markSession: (session, outcome) => USAGE_LEDGER_ON && usageLedger.all().some((r) => r.kind === 'run' && r.session === session) &&
    usageLedger.append(outcomeLine({ session, outcome, by: 'orchestrator' })),
  // One finished run by its task id, from a decision that names it (work-marks.mjs). by: 'merge' or 'owner'.
  markTask: (task, outcome, by) => USAGE_LEDGER_ON && usageLedger.all().some((r) => r.kind === 'run' && r.task === String(task)) &&
    usageLedger.append(outcomeLine({ task, outcome, by })),
};
function handoffLeader(opts) {
  return switchLeaderJob({
    ...opts, privacy, state, queues, activeJobs, startingJobs, limitHeld, drainingForRestart,
    save: () => saveStateNow(), releaseLimitHold, scheduleLimitSummary,
    stopActiveJob: (job) => {
      try { job.child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { job.child.kill('SIGKILL'); } catch {} }, 3000);
    },
    startTask: (task) => { runNextTask(task).catch((err) => console.error('Leader switch start failed:', err)); },
  });
}
// ---- The Claude account of the leader (src/orchestra/leader-account.mjs) ----
const LEADER_KEY = 'orchestra:leader';
const leaderAccount = createLeaderAccount({ pool: claudePool, getOrchestra: () => state.orchestra, save: () => saveStateNow() });
const limitAccount = (agentId, sub) => (claudePool.multi && agentId === 'claude' ? sub || null : null);

// The held leader turn, if it can start right now (nothing else is running in its queue).
function heldLeaderTurn() {
  const task = limitHeld.get(LEADER_KEY);
  return task && task.agentId === 'claude' && seatable(task) && task.orchestra.generation === state.orchestra.generation &&
    !activeJobs.has(LEADER_KEY) && !startingJobs.has(LEADER_KEY) ? task : null;
}

// Move the leader to another account. A running reply finishes where it is; a paused turn starts again right away
// in a new session, ahead of whatever waits behind it. Moving to the reserve is always the owner's own choice.
function moveLeader(id) {
  const held = heldLeaderTurn();
  if (!leaderAccount.seat(id)) return false;
  const reserve = id === claudePool.reserveId?.();
  claudePool.setManual?.(reserve ? { leader: true, ...primaryMark() } : { leader: false });
  // What waited for the limit moves with an explicit choice of the reserve, and only then.
  if (reserve) for (const task of getQueue(LEADER_KEY)) delete task.waited;
  if (held && !drainingForRestart) {
    releaseLimitHold(LEADER_KEY);
    scheduleLimitSummary(500);
    const next = reseatTask(held);
    if (reserve) delete next.waited;
    persistJob(LEADER_KEY, next);
    runNextTask(next).catch((err) => console.error('Leader move start failed:', err));
  }
  return true;
}

// The owner's manual switch of new tasks, or back to the ordinary account for both.
const primaryBusy = () => claudePool.limitFor({}).until > Date.now();
const primaryMark = () => (claudePool.manual().leader || claudePool.manual().tasks ? {} : { sawBusy: primaryBusy(), reminded: false });
function setReserveTasks(on) {
  if (!claudePool.reserveId() || (on && claudePool.exhaustedUntil(claudePool.reserveId()))) return false;
  const done = claudePool.setManual(on ? { tasks: true, told: 0, spill: 0, ...primaryMark() } : { tasks: false });
  if (done && !on) recheckKept();
  return done;
}
// What waited for the margin of the ordinary account is looked at again right away.
const recheckKept = () => setTimeout(() => limitTick().catch((err) => console.error('Limit tick:', err.message)), 200).unref();
function backToPrimary() {
  claudePool.setManual({ tasks: false });
  recheckKept();
  if (claudePool.manual().leader) moveLeader(claudePool.freeSub() || claudePool.limitFor({}).subId);
}
// For the menu, /usage and the orchestrator's tool: what is on the reserve now and what is left there.
function manualAccounts() {
  const reserve = claudePool.reserveId?.();
  if (!reserve || hasCcSwitchRoute()) return null;
  const { leader = false, tasks = false } = claudePool.manual();
  const primary = claudePool.freeSub() || claudePool.limitFor({}).subId;
  return { reserve, primary, leader, tasks, floor: FLOOR_PCT, line: `${limitText(primary)}\n${limitText(reserve)}` };
}
function manualNote() {
  const m = manualAccounts();
  if (!m || (!m.leader && !m.tasks)) return '';
  const what = m.leader && m.tasks ? t('the orchestrator and new tasks') : m.leader ? t('the orchestrator') : t('new tasks');
  return t('\ud83d\udd11 Switched by hand: {what} on the Claude account {account}.', { what, account: m.reserve });
}
// The ordinary account is free again: say so once, never switch by itself.
function remindPrimaryFree() {
  const m = claudePool.manual?.() || {};
  if (!m.leader && !m.tasks) return;
  if (primaryBusy()) { if (!m.sawBusy) claudePool.setManual({ sawBusy: true }); return; }
  if (!m.sawBusy || m.reminded) return;
  claudePool.setManual({ reminded: true });
  tgSend(OWNER_ID, 0, `${t('\u2705 The ordinary Claude account is free again. Nothing was switched back.')}\n${manualNote()}`,
    { reply_markup: { inline_keyboard: [[{ text: t('\u21a9\ufe0f Return to the ordinary account'), callback_data: 'lq:primary' }]] } }).catch(() => null);
}
// May this run use the reserve because the owner switched to it? Never for work that was already waiting for a limit.
// While new tasks are switched there: a session that sits on the reserve goes on there, and every new task of the owner or
// of the orchestrator starts there, from automatic turns too. A session of the ordinary account stays where it is.
function manualAllows(task, convId) {
  const m = claudePool.manual?.() || {};
  // What waited for the reset of the reserve itself goes back there; what waited for another limit never does.
  if ((task.waited || task.quotaContinuation) && !task.reserveWait) return false;
  const meta = task.orchestra;
  if (meta?.leader) return Boolean(m.leader);
  if (!m.tasks || meta?.ticket) return false; // a ticket carries the words of other people
  const shiftItem = Boolean(meta?.shift && meta.backlogRun); // the list work of a night shift has a permission of its own
  if (shiftItem) return false;
  if (convId) return claudePool.reservedFor(convId);
  if (!meta) return !task.loopRun && !task.quiet;
  if (ownerTurn(task) || meta.ownerDirected === true) return true;
  return meta.from === 'orchestrator'; // a worker's own message never opens a session there
}

// ---- The margin of the ordinary account (CLAUDE_SUB_FLOOR_PCT, percent left; 0 turns it off) ----
// While new tasks are switched to the reserve, no task is started on an ordinary account that has only this much left:
// the rest is for the orchestrator. Runs already going are not touched.
const FLOOR_PCT = (() => {
  const raw = String(ENV.CLAUDE_SUB_FLOOR_PCT ?? '').trim();
  const n = raw ? Number(raw) : 3;
  return n >= 0 && n <= 50 ? n : 3;
})();
const keptUntil = (id) => (LIMIT_ON && claudePool.manual().tasks && !hasCcSwitchRoute() ? floorUntil(usageFor(state, id), FLOOR_PCT) : 0);
// Would this launch take from the margin? null: no; { only }: a new session goes to these accounts; { until, sub }: wait.
function marginFor(task, convId) {
  const meta = task.orchestra;
  // The orchestrator, an approved operation and whoever talks by voice are what the margin is for, or cannot wait.
  if (task.reserve || meta?.leader || !(task.loopRun || limitRepeatable(task))) return null;
  const own = convId ? claudePool.accountOf(convId) : null;
  if (own) { const until = keptUntil(own); return until ? { until, sub: own } : null; }
  const ids = claudePool.enabled.map((s) => s.id);
  const open = ids.filter((id) => !keptUntil(id));
  if (open.length === ids.length) return null;
  const free = open.filter((id) => !claudePool.exhaustedUntil(id));
  if (free.length) return { only: free };
  return ids.map((sub) => ({ sub, until: Math.max(keptUntil(sub), claudePool.exhaustedUntil(sub)) })).sort((a, b) => a.until - b.until)[0];
}
// Under the switch nothing leaves the spent reserve by itself: until when its work waits, or 0. The owner's "move to the
// ordinary account" button lifts the wait for that one limit (manual.spill).
function reserveSpentUntil() {
  const m = claudePool.manual?.() || {};
  const account = claudePool.reserveId?.();
  if (!m.tasks || !account || hasCcSwitchRoute() || m.spill > Date.now()) return 0;
  return claudePool.exhaustedUntil(account);
}
// Would this run have gone to the reserve, were it not spent? Then it waits for the reset there.
const waitsForReserve = (task, convId) => Boolean(LIMIT_ON && !task.reserve && !task.orchestra?.leader &&
  (task.loopRun || limitRepeatable(task)) && reserveSpentUntil() && manualAllows(task, convId));
// The reserve ran out under the switch: the owner hears it once per limit, not once per task.
function noteReserveSpent() {
  const m = claudePool.manual?.() || {};
  const account = claudePool.reserveId?.();
  const until = m.tasks && account ? claudePool.exhaustedUntil(account) : 0;
  if (!until) return false;
  if (m.told > Date.now()) return true;
  claudePool.setManual({ told: until });
  const values = { account, reset: clockText(until, QUOTA_TZ) };
  tgSend(OWNER_ID, 0, LIMIT_ON
    ? t('\u23f8 The reserve account {account} is at its limit until {reset}. Its sessions and new tasks wait for the reset; nothing is moved without your word.', values)
    : t('\u23f8 The reserve account {account} is at its limit until {reset}.', values),
    LIMIT_ON ? { reply_markup: { inline_keyboard: [[{ text: t('\u21aa\ufe0f Move to the ordinary account'), callback_data: 'lq:spill' }]] } } : {}).catch(() => null);
  return true;
}

// Part of every limit tick: what waited for the margin goes on when the window is new or the owner switched back.
async function keptTick() {
  if (claudePool.manual?.().tasks) await usageLogins.refresh();
  noteReserveSpent();
  // A few at a time, like the waves after a limit.
  for (const e of sortEntries(waitingEntries(state)).filter(keptEntry).slice(0, LIMIT_CFG.waveSize || LIMIT_DEFAULTS.waveSize)) {
    const task = limitHeld.get(e.jobKey);
    if (!task || activeJobs.has(e.jobKey) || startingJobs.has(e.jobKey) || (e.source === 'reserve' ? reserveSpentUntil() : marginFor(task, e.convId)?.until)) continue;
    if (!orchestra.wakeSlot(task)) continue; // held work sleeps without a heavy slot: it takes one back first
    releaseLimitHold(e.jobKey);
    scheduleLimitSummary(500);
    runNextTask(task).catch((err) => console.error('Kept task start failed:', err));
  }
  for (const [key, loop] of Object.entries(state.loops)) {
    if (!loop.floorWait || waitsForReserve({ loopRun: true }, loop.convId || null) || marginFor({ loopRun: true }, loop.convId || null)?.until) continue;
    delete loop.floorWait;
    loop.nextAt = Date.now();
    clearTimeout(loopTimers.get(key));
    loopTimers.delete(key);
    scheduleLoop(key);
  }
}

// Night shift: the owner may let its tasks use the reserve until a time he names (claudePool.setGrant, reachable only from his
// button, command or own turn). The ordinary account still goes first: the reserve takes a task when that one is at its limit
// or the pace of the shift has no room on it. Asked again at every start, so nothing outlives the permission.
const GRANT_TAIL_MS = 15 * 60_000; // too little time left for a useful run
function grantAllows(task, convId) {
  const meta = task.orchestra;
  if (!meta?.shift || meta.shift !== state.orchestra?.shift?.id || meta.leader || meta.ownerApproval || claudePool.grantUntil() - Date.now() < GRANT_TAIL_MS) return false;
  return meta.preferReserve === true || claudePool.limitFor({ convId }).until > Date.now() || Boolean(marginFor(task, convId)?.until);
}
// Would a delegated task with these facts start on the reserve? The same two rules as at the start of a run.
function runsOnReserve({ convId = null, ...facts } = {}) {
  const spare = claudePool.reserveId?.();
  if (!spare || hasCcSwitchRoute() || claudePool.exhaustedUntil(spare)) return false;
  const task = { orchestra: facts };
  return manualAllows(task, convId) || grantAllows(task, convId);
}
// The permission is over: runs it had put on the reserve stop there and go on with the ordinary account in the same folder.
function returnGrantedRuns() {
  if (claudePool.grantUntil()) return;
  for (const job of activeJobs.values()) {
    if (!job.task.byGrant || job.stopped || job.steered || job.finishing || job.handover) continue;
    job.handover = true;
    signalJob(job, 'SIGTERM');
    setTimeout(() => signalJob(job, 'SIGKILL'), 5000).unref();
  }
}
// What the pace of the shift looks at: the ordinary accounts in their order, then the reserve while it is allowed.
function shiftAccounts() {
  usageLogins.refresh();
  if (hasCcSwitchRoute()) return null; // not a subscription: no windows to pace by
  const at = Date.now();
  // Also the ones that are only starting or wait for the reset of their account: they will need its window.
  const parked = new Map(waitingEntries(state).map((e) => [e.jobKey, e.sub]));
  const seat = (key, task) => activeJobs.get(key)?.subscription || parked.get(key) || (task.orchestra?.preferReserve ? claudePool.reserveId() : task.orchestra?.paceAccount);
  const seats = Object.entries(state.jobs || {}).filter(([, j]) => j.active?.agentId === 'claude' && !j.active.orchestra?.leader)
    .map(([key, j]) => ({ id: seat(key, j.active), shift: j.active.orchestra?.shift }));
  const shift = state.orchestra?.shift?.id;
  // `running` is what the shift itself runs on the account; `total` is everything that spends its window.
  const row = (id, reserve = false) => { const here = seats.filter((x) => x.id === id);
    return { id, reserve, usage: usageFor(state, claudePool.multi ? id : null) || usageFor(state, id), limitedUntil: Math.max(claudePool.exhaustedUntil(id), reserve ? 0 : keptUntil(id)),
      running: here.filter((x) => shift && x.shift === shift).length, total: here.length }; };
  const order = [...new Set([...claudePool.priority(), ...claudePool.enabled.map((s) => s.id)])].map((id) => row(id));
  return claudePool.grantUntil() - at >= GRANT_TAIL_MS ? [...order, row(claudePool.reserveId(), true)] : order;
}
const shiftGrant = { reserve: () => (hasCcSwitchRoute() ? null : claudePool.reserveId?.() || null), until: () => claudePool.grantUntil?.() || 0,
  set(until) { const done = claudePool.setGrant(until); if (done && until === null) returnGrantedRuns(); else if (done) setTimeout(() => limitTick().catch((err) => console.error('Limit tick:', err.message)), 200).unref(); return done; } };

function announceLeaderMove(from, to) {
  const s = state.orchestra;
  const text = claudePool.disabled(from)
    ? t('🔑 The leader moved to the Claude account {to}: {from} is switched off. The recent dialog goes into the new session.', { to, from })
    : t('🔑 The leader moved to the free Claude account {to}: {from} is at its limit. The recent dialog goes into the new session.', { to, from });
  tgSend(s.chatId, s.threadId, text)
    .catch(() => null);
}

// A paused leader does not wait for its account while another one is free.
function reseatHeldLeader() {
  const held = heldLeaderTurn();
  if (!held || drainingForRestart) return;
  const from = claudePool.limitFor({ convId: state.orchestra.convId }).subId || limitStore(state).entries[LEADER_KEY]?.sub;
  // From a disabled account the leader leaves at once, also when the others are limited: it then waits on one of them.
  const off = Boolean(from) && claudePool.disabled(from);
  const to = off ? claudePool.freeSub() || claudePool.limitFor({}).subId
    : from && claudePool.exhaustedUntil(from) ? claudePool.freeSub(from) : null;
  if (to && moveLeader(to)) announceLeaderMove(from, to);
}

// Told to the owner when an old session cannot be resumed on its account and goes on as a new one.
// Taken before the prompt is rewritten for the new session.
const sessionMoveTitle = (task) => statusTitle({ displayTitle: task.displayTitle, prompt: task.prompt });
function announceSessionMove(task, title, account, lines, reserve = false) {
  const why = !reserve ? t('switched off') : claudePool.manual().tasks && claudePool.exhaustedUntil(account)
    ? t('the reserve, now at its limit') : t('the reserve: it is used only when you say so');
  const about = { project: getProjectLabel(task.projectKey), title, account, why };
  const text = lines
    ? t('↪️ {project}, task "{title}". This session was on the Claude account {account}, which is {why}. It continues in a new session on the main account with the recent lines of the dialog.', about)
    : t('↪️ {project}, task "{title}". This session was on the Claude account {account}, which is {why}. It continues in a new session on the main account; no saved lines of the dialog were found.', about);
  const until = Math.max(claudePool.limitFor({}).until, marginFor({ ...task, reserve: undefined }, null)?.until || 0);
  const wait = LIMIT_ON && until > Date.now() && limitParkable(task)
    ? `\n${t('The main account is at its limit, reset {reset}: the task waits.', { reset: formatReset(until, Date.now(), QUOTA_TZ) })}` : '';
  return tgSend(task.chatId, task.threadId, text + wait).catch(() => null);
}

// Work that waited for the reset of an account that is now disabled is not started. The session file stays.
async function dropDisabledWork(task, account) {
  releaseLimitHold(task.jobKey);
  skipUnstartedTask(task.jobKey);
  saveStateNow();
  scheduleLimitSummary(500);
  const text = t('⏹ Not started: this task was waiting for the Claude account {account}, which is switched off. It is removed from the queue; the session dialog is kept. Send the request again if it is still needed.', { account });
  await tgSend(task.chatId, task.threadId, text).catch(() => null);
  if (task.orchestra && !task.orchestra.superseded) {
    await orchestra.finish(task, task.explicitConvId || null, text, false, 'stopped').catch(error => console.error('Orchestra completion:', error.message));
  }
}

// What the queue of heavy tasks asks: could this task take a heavy slot on another host? Only a session that may leave
// this server and keeps to the owner's own account can; the reserve key never leaves.
const hostSlots = {
  busy: () => remoteHosts.heavyBusy(),
  free(dest, meta, text) {
    if (!remoteHosts.enabled || hasCcSwitchRoute()) return 0;
    if (!dest) return remoteHosts.heavyRoom();
    if (dest.agent !== 'claude' || meta?.ownerApproval || meta?.scope) return 0;
    const spare = claudePool.reserveId();
    // The reserve key goes only to a host that lists it.
    const reserve = spare && !claudePool.exhaustedUntil(spare) && (meta?.preferReserve || manualAllows({ orchestra: meta }, dest.id || null));
    const pinned = dest.id ? remoteHosts.pinnedTo(dest.id) : null;
    if (dest.id && !pinned) return 0; // a session that started here stays here
    return remoteHosts.heavyRoom({ project: dest.project, text, only: pinned, account: reserve ? spare : 'default' });
  },
};
const coreMetrics = !clientMode() ? createCoreMetrics({ url: ENV.ORBIT_CORE_METRICS_URL, tokenFile: ENV.ORBIT_CORE_METRICS_TOKEN_FILE }) : null;
const inactiveHours = Number(ENV.ORBIT_CORE_INACTIVITY_HOURS);
const orchestra = connectOrchestra({
  ticketEnv: ENV, // the worker's settings file, not only process.env: the ticket token lives there
  content: (args) => { if (!content) throw new Error(t('The content topic is not available in this installation.')); return content.tool(args); },
  metrics: coreMetrics, inactiveHours: Number.isInteger(inactiveHours) && inactiveHours >= 1 && inactiveHours <= 168 ? inactiveHours : 12,
  usage: usageHooks, codeModelOnly: (project) => codexCodeModelOnly(project, ENV),
  client: clientMode(),
  deliverChallenge:({scope,shortcutId},text)=> shortcutId ? jarvis.challenge(shortcutId,text) : rtc?.challenge(scope,text),
  notifyVoice:text=>rtc?.notify(text), posts, voiceQueue, state, dir: DATA_DIR, owner: OWNER_ID, save: () => saveStateNow(),
  getCtx, getJobKey, getProjectDir, registry, trusted: TRUSTED_OWNER, listProjects,
  activeJobs, enqueueTask, stopJob, handoffLeader, hostSlots,
  // What waits for a limit reset (and whatever is queued behind it) runs nothing: it holds no heavy slot.
  sleepingTasks: () => [...limitHeld].flatMap(([key, head]) => [head, ...(queues.get(key) || [])]),
  accounts: { list: leaderAccount.list, use: moveLeader, manual: manualAccounts, refresh: () => usageLogins.refresh(), tasks: setReserveTasks, note: manualNote, back: backToPrimary, shift: shiftAccounts, grant: shiftGrant, runsOnReserve }, uploadPhoto: async (where, file) => { const sent = await uploadArtifact(where, file); if (!sent?.ok) throw new Error(sent?.description || 'sendPhoto'); return sent.result?.message_id; }, restoreWorkdir, createProjectTopic, topicDeepLink, tgSend, voiceButton, privacy,
  providerLimited: (id, at) => quotaHeldUntil(state, id, at) > 0 || (id === 'claude' && claudePool.limitFor({}).until > at),
  editLimitNotice: (chat_id, message_id, text, reply_markup) => tg('editMessageText', { chat_id, message_id, text, reply_markup }),
  // Owner decisions must not wait behind status edits in the scheduler: both card calls go out as 'high'.
  editApproval:(chat_id,message_id,view) => tg('editMessageText',{chat_id,message_id,...view,parse_mode:'HTML'},{priority:'high'}),
  // Last resort for a decided card whose text cannot be replaced: drop the Confirm/Reject buttons.
  stripApproval:(chat_id,message_id) => tg('editMessageReplyMarkup',{chat_id,message_id,reply_markup:{inline_keyboard:[]}},{priority:'high'}) });
if (coreMetrics && orchestra.enabled()) void coreMetrics.refresh().catch(() => {});
// Channel assistant (/channel): candidate news from chosen source channels -> card -> rewrite in the author's voice -> publish on a button.
// Owner-only and never automatic. Off until /channel on; CHANNEL_ASSISTANT=0 removes it entirely.
const channelRuns = TRUSTED_OWNER && ENV.CHANNEL_ASSISTANT !== '0' ? createChannelExecutors({
  env: ENV, cwd: os.tmpdir(), pool: claudePool, state, save: () => saveStateNow(), agentEnv, routed: hasCcSwitchRoute,
  binary: (id) => findBinary(ENV[`${id.toUpperCase()}_BIN`] || id),
  models: { claude: ENV.CHANNEL_MODEL || CHANNEL_MODEL, score: ENV.CHANNEL_SCORE_MODEL || CHANNEL_SCORE_MODEL },
  log: (entry) => console.error(JSON.stringify(entry)),
}) : null;
const channel = TRUSTED_OWNER && ENV.CHANNEL_ASSISTANT !== '0' ? createChannel({
  dir: path.join(DATA_DIR, 'channel'), owner: OWNER_ID, userbot: createUserbot({ env: ENV }),
  tg, send: (chatId, threadId, text, extra) => tgSend(chatId, threadId, text, extra),
  sendRich: (body) => sendRichPost('sendRichMessage', body), postChannel: ENV.TELEGRAM_POST_CHANNEL,
  feedLink: (chatId) => channelLink({ url: TMA_URL, owner: OWNER_ID, chatId, bot: botProfile, shortName: ENV.TMA_SHORT_NAME }),
  // Legacy photo previews and the userbot fallback for inaccessible Telegram references.
  downloadMedia: async (fileId) => {
    const { file_path } = await tg('getFile', { file_id: fileId });
    if (WORKER_MODE) return Buffer.from(await gatewayCall('downloadFile', { file_path }), 'base64');
    const res = await fetch(`${FILE_BASE}/${file_path}`, { signal: AbortSignal.timeout(60000), redirect: 'error' });
    if (!res.ok) throw new Error(`File download failed: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  },
  // Under the gateway the worker may not address a channel itself: the gateway posts to TELEGRAM_POST_CHANNEL after the owner's button press.
  ...(WORKER_MODE ? { publishRich: async (id, body) => {
    const response = await gatewayCall('publishChannelPost', { id, rich_message: body.rich_message, ...(body.cover ? { cover: body.cover } : {}), ...(body.uploads ? { uploads: body.uploads } : {}) });
    if (!response?.ok) throw new Error(response?.description || t('Publishing error'));
    return response.result;
  } } : {}),
  run: channelRuns?.run, runScore: channelRuns?.score,
  // A post without a primary source: one more model call whose only tool is web search (Claude accounts only).
  findRun: channelRuns?.find || null, tz: QUOTA_TZ,
  draw: channelRuns?.draw || null,
  createTopic: async (chatId, name) => (await tg('createForumTopic', { chat_id: chatId, name })).message_thread_id,
  orchestraChat: () => state.orchestra?.chatId || null,
  log: (entry) => console.error(JSON.stringify(entry)),
}) : null;
// The "Content" topic: finished reels as packs the owner ticks off (docs/content.md). Filled only by the orchestrator's tool.
const content = TRUSTED_OWNER ? openContent() : null;
function openContent() {
  const scope = artifactScope(PROJECTS_DIR, PROJECTS_DIR, { managedDir: worktreesRoot(), dataDir: DATA_DIR, blockedDirs: [TMP_DIR] });
  try {
    return createContent({ dir: DATA_DIR, tmpDir: TMP_DIR, owner: OWNER_ID, tz: QUOTA_TZ, tg, link: topicDeepLink,
      check: (file) => readArtifact(restrictArtifactScope(scope, privacy.sealedDirs(PROJECTS_DIR, worktreesRoot())), file, { limit: 4 * 1024 ** 3, read: false }),
      upload: (where, file, { onStart }) => withRetry(() => tgScheduler.run(file.video ? 'sendVideo' : file.document ? 'sendDocument' : 'sendPhoto', { chat_id: where.chatId }, {},
        () => { onStart(); return uploadArtifact(where, { ...file, silent: true, exact: true }); })),
      forumChat: () => (orchestra.enabled() && state.orchestra.chatId < 0 ? state.orchestra.chatId : null),
      notify: (id, text) => orchestra.notice(id, text), stopping: () => drainingForRestart });
  } catch (error) { console.error('Content topic:', error.message); return null; }
}
if (content) setInterval(() => content.tick().catch((err) => console.error('Content tick:', err.message)), 5000).unref();
const isOwnerLeaderTurn = (task) => Boolean(task?.orchestra?.leader && !task.orchestra.voice && ownerTurn(task));
const privateUi = createPrivateUi({
  privacy, listProjects, isTrusted: TRUSTED_OWNER,
  currentProject: (ctx) => ctx.projectKey,
  vast: {
    async snapshot() {
      const unit = TRUSTED_OWNER ? await vastService.activeUnit().catch(() => null) : null;
      const snap = unit ? await vastService.status().catch(() => null) : null;
      const session = state.vastSession;
      return { unit, phase: session?.phase || null, error: session?.error || null, spent: snap?.spent_usd ?? null, budget: snap?.budget_usd ?? null };
    },
    start: (ctx, preset) => vastCoordinator.start({ chatId: ctx.chatId, threadId: ctx.threadId }, preset, 10),
    stop: () => stopVast(),
  },
  orchestrator: {
    enabled: () => orchestra.enabled(),
    agent: () => state.orchestra.agent,
    configure: (agent) => orchestra.configure({ chatId: state.orchestra.chatId, threadId: state.orchestra.threadId, agent }),
  },
  fallbackAgent: () => [DEFAULT_AGENT, ...registry.list().map(a => a.id)].find(id => !privacy.isPrivateAgent(id) && registry.getExact(id)?.resolvedBin) || null,
  idle: { remaining: () => vastIdle.remaining() },
});
setInterval(returnGrantedRuns, 1000).unref(); // to the second, also while a restart waits for the running tasks
setInterval(() => {
  if (drainingForRestart || !orchestra.enabled()) return;
  const running = [...activeJobs.values()].filter(j => !j.task.orchestra?.leader)
    .map(j => ({ target: j.convId || `new:${j.task.id}`, startedAt: j.startedAt }));
  orchestra.tick(running).catch(err => console.error('Orchestra tick:', err.message));
}, 15000).unref();

if (channel) setInterval(() => { if (!drainingForRestart) channel.tick().catch((err) => console.error('Channel tick:', err.message)); }, 60000).unref();

let quotaResuming = false;
setInterval(async () => {
  if (drainingForRestart || quotaResuming) return;
  quotaResuming = true;
  try {
    await runQuotaAutoResumes(state, { saveState, enqueueTask, notify: (p, r) => tgSend(p.chatId, p.threadId,
      r.ok ? t('⏰ The limit has reset — continuing the interrupted task.') : r.gaveUp ? t('⚠️ Auto-resume failed. Press "Continue now".') : `⚠️ ${r.text}`) });
  } catch (err) { console.error('Quota auto-resume tick:', err); }
  finally { quotaResuming = false; }
}, 30000).unref();

// ---- Subscription limit: paused sessions come back by themselves (limit-queue.mjs) ----
// A session cut off by "You've hit your 5-hour limit" stays in state.jobs as the head of its queue (limitHeld), so
// a restart loses nothing; after the reset a light probe call confirms the limit is gone and the sessions go back
// in waves. LIMIT_AUTORESUME=0 turns it off (the old per-session "Continue" button is used then).
const LIMIT_ON = ENV.LIMIT_AUTORESUME !== '0';
const LIMIT_CFG = {
  ...(Number(ENV.LIMIT_WAVE_SIZE) >= 1 ? { waveSize: Math.floor(Number(ENV.LIMIT_WAVE_SIZE)) } : {}),
  ...(Number(ENV.LIMIT_WAVE_PAUSE_MIN) >= 1 ? { wavePauseMs: Number(ENV.LIMIT_WAVE_PAUSE_MIN) * 60_000 } : {}),
  ...(Number(ENV.LIMIT_WAVE_MAX_UTIL) > 0 && Number(ENV.LIMIT_WAVE_MAX_UTIL) <= 1 ? { maxUtil: Number(ENV.LIMIT_WAVE_MAX_UTIL) } : {}),
};
const limitHeld = new Map(); // jobKey -> the paused task (also persisted as state.jobs[jobKey].active)
let limitTicking = false;
let limitPublishTimer = null;

// How long the background commands of a session that hit the limit may go on. The leader answers people: it waits less.
const LIMIT_BG_WAIT_MS = (Number(ENV.LIMIT_BG_WAIT_MIN) > 0 ? Number(ENV.LIMIT_BG_WAIT_MIN) : 30) * 60_000;
const limitBgWaitMs = (task) => (task.orchestra?.leader ? Math.min(LIMIT_BG_WAIT_MS, 2 * 60_000) : LIMIT_BG_WAIT_MS);
// Commands that still use the CPU (a render, a long test run) get longer than idle ones (a dev server, a wait loop).
const LIMIT_BG_MAX_MS = (Number(ENV.LIMIT_BG_MAX_MIN) > 0 ? Number(ENV.LIMIT_BG_MAX_MIN) : 240) * 60_000;
// May the task wait for the reset in its queue? Moving to a free account is a separate question, asked first (freeSeat).
const limitParkable = (task) => LIMIT_ON && limitRepeatable(task);

function holdForLimit(task, { convId, until, limitKind, source, sub, kind, label, title = null }) {
  // Neither the held task nor what already queued behind it goes to the reserve by itself, unless it waits for the reserve.
  if (source !== 'reserve') {
    delete task.reserveWait;
    task.waited = true;
    for (const next of state.jobs?.[task.jobKey]?.queued || []) next.waited = true;
  }
  limitHeld.set(task.jobKey, task);
  startingJobs.delete(task.jobKey);
  persistJob(task.jobKey, task);
  holdEntry(state, task, { convId, until, limitKind, source, sub, kind, title, project: label });
  saveStateNow();
  scheduleLimitSummary();
}

function releaseLimitHold(jobKey) {
  const had = limitHeld.delete(jobKey);
  if (limitStore(state).entries[jobKey]) delete limitStore(state).entries[jobKey];
  return had;
}

function scheduleLimitSummary(delayMs = 3000) {
  if (limitPublishTimer) return;
  limitPublishTimer = setTimeout(() => { limitPublishTimer = null; publishLimitSummary().catch((err) => console.error('Limit summary:', err.message)); }, delayMs);
  limitPublishTimer.unref?.();
}

// One message for the whole pause, edited as it changes: sessions that fail together are one notification.
async function publishLimitSummary() {
  const q = limitStore(state);
  const text = summaryText(state, QUOTA_TZ);
  const waiting = waitingEntries(state).length;
  if (!waiting && !q.summary) return;
  const urgent = reserveOffer(sortEntries(waitingEntries(state)));
  const full = urgent ? `${text}\n\n${urgent.line}` : text;
  const rows = urgent?.rows || [];
  const markup = waiting ? { inline_keyboard: [...rows, [{ text: t('▶️ Continue now'), callback_data: 'lq:now' }, { text: t('🗑 Drop the queue'), callback_data: 'lq:drop' }]] } : { inline_keyboard: [] };
  const shown = `${full}${rows.map((r) => r[0].callback_data).join()}`;
  if (q.summary?.text === shown) return;
  if (q.summary?.messageId) {
    const edited = await tg('editMessageText', { chat_id: OWNER_ID, message_id: q.summary.messageId, text: full, reply_markup: markup }).catch(() => null);
    if (edited) { q.summary.text = shown; if (!waiting) q.summary = null; saveState(state); return; }
  }
  if (!waiting) { q.summary = null; return; }
  const sent = await tgSend(OWNER_ID, 0, full, { reply_markup: markup }).catch(() => null);
  q.summary = sent?.message_id ? { messageId: sent.message_id, text: shown } : null;
  saveState(state);
}

// ---- The reserve account (CLAUDE_SUB_RESERVE): only the owner's button under a waiting task spends it ----
function limitText(id, now = Date.now()) {
  return accountLimitLine({ id, reserve: id === claudePool.reserveId(), usage: usageFor(state, id),
    limitedUntil: claudePool.exhaustedUntil(id), now, tz: QUOTA_TZ });
}

// { line, rows } for the waiting tasks that may be sent to the reserve, or null.
function reserveOffer(entries, now = Date.now()) {
  const account = claudePool.reserveId?.();
  if (!account || hasCcSwitchRoute()) return null;
  const list = entries.filter((e) => e.agentId === 'claude' && (e.source === 'floor' || claudePool.limitFor({ convId: e.convId }).until > now)).slice(0, 8);
  if (!list.length) return null;
  const rows = claudePool.exhaustedUntil(account) ? [] : list.map((e) => [{
    text: entries.length > 1 ? t('🚨 Urgent, on the reserve: {title}', { title: String(e.title).slice(0, 32) }) : t('🚨 Urgent: run on the reserve'),
    callback_data: `lq:res:${e.taskId}`,
  }]);
  return { line: limitText(account, now), rows };
}

// The button: this one task goes to the reserve account. Whatever comes after it uses the ordinary accounts again.
async function runOnReserve(taskId, answer) {
  let jobKey = null, task = null, head = false;
  for (const [key, held] of limitHeld) {
    const hit = held.id === taskId ? held : getQueue(key).find((x) => x.id === taskId);
    if (hit) { jobKey = key; task = hit; head = hit === held; break; }
  }
  const account = claudePool.reserveId();
  if (!task || !account || task.agentId !== 'claude' || drainingForRestart || hasCcSwitchRoute() ||
      activeJobs.has(jobKey) || startingJobs.has(jobKey)) return answer(t('Already started or no longer waiting'));
  // A button answer is short: the whole line with both windows does not fit there.
  const until = claudePool.exhaustedUntil(account);
  if (until) return answer(t('Reserve account {account}: at its limit until {reset}.', { account, reset: clockText(until, QUOTA_TZ) }));
  if (head) {
    // A paused turn is stored as "continue after the reset": the run and the dialog keep the name of the request.
    task.displayTitle = limitStore(state).entries[jobKey]?.title || task.displayTitle;
    releaseLimitHold(jobKey);
  } else {
    const queue = getQueue(jobKey);
    queue.splice(queue.indexOf(task), 1);
    persistJob(jobKey);
    task = { ...task, jobKey: `sess:${task.chatId}:${task.threadId ?? 0}:res-${taskId}`, parallelInTopic: true, preserveMainConv: true };
  }
  // The topic's next message must know what this run did: it takes the dialog from here, not from the paused session.
  if (head && !task.parallelInTopic) delete task.preserveMainConv;
  task.reserve = account;
  task.button = true;
  persistJob(task.jobKey, task);
  saveStateNow();
  scheduleLimitSummary(500);
  await answer(t('Running on the reserve'));
  await tgSend(task.chatId, task.threadId, t('🚨 This task runs on the reserve account {account}. The next ones use the ordinary account again.', { account }),
    task.userMsgId ? { reply_parameters: { message_id: task.userMsgId, allow_sending_without_reply: true } } : {}).catch(() => null);
  runNextTask(task).catch((err) => console.error('Reserve run failed:', err));
}

// The probe is the bot's own overhead and a fresh reading of the windows: both go to the usage ledger (never throws).
function recordProbeUsage(agent, out, code, startedAt, sub) {
  try {
    if (!USAGE_LEDGER_ON) return;
    const pacc = { convId: null, streamed: '', finalText: '', usage: null };
    for (const line of out.split('\n')) { try { agent.parseLine(line, pacc); } catch {} }
    usageLedger.append(buildRecord({ kind: 'probe', acc: pacc, startedAt, endedAt: Date.now(), sub, model: 'haiku', agent: 'claude', ok: code === 0 }));
  } catch {}
}

// A light call (the cheapest model, one turn, nothing saved) that tells whether the limit is over and brings the
// current usage windows. Only Claude has one; other agents are resumed on the clock alone.
function probeLimit(entry) {
  if (entry.agentId !== 'claude') return Promise.resolve({ ok: true });
  if (entry.sub && claudePool.disabled(entry.sub)) return Promise.resolve({ ok: false });
  if (entry.sub && entry.sub === claudePool.reserveId?.()) return Promise.resolve({ ok: false });
  const agent = registry.getExact('claude');
  if (!agent?.resolvedBin) return Promise.resolve({ ok: false });
  const sub = entry.sub ? claudePool.get(entry.sub) : null;
  return new Promise((resolve) => {
    let out = '', err = '', done = false;
    const probeStart = Date.now();
    const child = spawn('/usr/bin/nice', ['-n', '10', agent.resolvedBin, '-p', 'ok', '--output-format', 'stream-json', '--verbose',
      '--model', 'haiku', '--max-turns', '1', '--no-session-persistence'], {
      cwd: DATA_DIR, env: agentEnv({ AGY_BOT_SILENT: '1' }, 'claude', sub), stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      let rateLimit = null, result = null;
      for (const line of out.split('\n')) {
        if (!line.startsWith('{')) continue;
        try {
          const evt = JSON.parse(line);
          if (evt.type === 'rate_limit_event' && evt.rate_limit_info) rateLimit = evt.rate_limit_info;
          else if (evt.type === 'result') result = evt;
        } catch {}
      }
      recordProbeUsage(agent, out, code, probeStart, entry.sub);
      if (result && !result.is_error && code === 0) return resolve({ ok: true, rateLimit });
      const text = String(result?.result || '');
      const limit = detectLimit({ exitCode: code || 1, status: 'ERROR', stderr: err.slice(-1500), text: text.length < 600 ? text : '', rateLimit });
      resolve({ ok: false, rateLimit, until: limit && limit.source !== 'fallback' ? limit.until : null });
    };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish(124); }, 90_000);
    child.stdout.on('data', (c) => { out += c.toString('utf8'); if (out.length > 200_000) out = out.slice(-200_000); });
    child.stderr.on('data', (c) => { err += c.toString('utf8'); if (err.length > 4000) err = err.slice(-4000); });
    child.on('close', finish);
    child.on('error', (e) => { err += e.message; finish(1); });
  });
}

async function resumeLimited(entry) {
  const task = limitHeld.get(entry.jobKey);
  if (!task || task.id !== entry.taskId || state.jobs[entry.jobKey]?.active?.id !== task.id) { limitHeld.delete(entry.jobKey); return { gone: true }; }
  if (activeJobs.has(entry.jobKey) || startingJobs.has(entry.jobKey)) return { rejected: true };
  if (!orchestra.wakeSlot(task)) return { busy: true };
  limitHeld.delete(entry.jobKey);
  runNextTask(task).catch((err) => console.error('Limit resume failed:', err));
  return { ok: true };
}

async function limitTick() {
  if (!LIMIT_ON || drainingForRestart || limitTicking) return;
  limitTicking = true;
  try {
    // A held task that no longer exists (restart after the reset, the owner stopped it) is not waited for.
    for (const e of waitingEntries(state)) {
      if (!limitHeld.has(e.jobKey) && !startingJobs.has(e.jobKey) && state.jobs[e.jobKey]?.active?.id !== e.taskId) delete limitStore(state).entries[e.jobKey];
    }
    reseatHeldLeader();
    remindPrimaryFree();
    await keptTick();
    for (const e of waitingEntries(state)) { // before the probe: it would already spend the disabled account
      const task = e.agentId === 'claude' && e.sub && claudePool.disabled(e.sub) ? limitHeld.get(e.jobKey) : null;
      if (task && !seatable(task)) await dropDisabledWork(task, e.sub);
    }
    // A task parked for an account that is the reserve now moves to an ordinary one: never probed, never resumed there.
    for (const e of waitingEntries(state)) {
      const task = e.agentId === 'claude' && !keptEntry(e) && e.sub && e.sub === claudePool.reserveId?.() ? limitHeld.get(e.jobKey) : null;
      if (!task || activeJobs.has(e.jobKey) || startingJobs.has(e.jobKey) || !orchestra.wakeSlot(task)) continue;
      releaseLimitHold(e.jobKey);
      runNextTask(task).catch((err) => console.error('Reserve move failed:', err));
    }
    // Shift tasks cut off by the limit go to the reserve while the owner allows it: one per tick, not all at once.
    const spare = claudePool.reserveId?.();
    const next = spare && !hasCcSwitchRoute() && !claudePool.exhaustedUntil(spare) && sortEntries(waitingEntries(state))
      .find((e) => { const task = limitHeld.get(e.jobKey); return task?.agentId === 'claude' && !activeJobs.has(e.jobKey) && !startingJobs.has(e.jobKey) && grantAllows(task, e.convId) && orchestra.wakeSlot(task); });
    if (next) {
      const task = limitHeld.get(next.jobKey);
      releaseLimitHold(next.jobKey);
      runNextTask(task).catch((err) => console.error('Shift run on the reserve failed:', err));
    }
    const out = await runLimitTick(state, {
      cfg: LIMIT_CFG, save: () => saveStateNow(), probe: probeLimit, resume: resumeLimited,
      probeOk: (e) => { if (e.sub) claudePool.clearExhausted(e.sub); clearQuotaHold(state, e.agentId); },
    });
    if (out.resumed.length || out.failed.length || out.probed.length) scheduleLimitSummary(500);
    await publishLimitSummary();
  } catch (err) { console.error('Limit tick:', err); }
  finally { limitTicking = false; }
}
if (LIMIT_ON) setInterval(limitTick, 30000).unref();

function stopLoop(jobKey) {
  clearTimeout(loopTimers.get(jobKey));
  loopTimers.delete(jobKey);
  if (!state.loops[jobKey]) return false;
  delete state.loops[jobKey];
  saveState(state);
  return true;
}

function scheduleLoop(jobKey) {
  if (drainingForRestart) return;
  const loop = state.loops[jobKey];
  if (!loop || loopTimers.has(jobKey) || activeJobs.has(jobKey) || startingJobs.has(jobKey) || getQueue(jobKey).length) return;
  if (isTopicCtx(loop.threadId) && (!state.contexts[makeCtxKey(loop.chatId, loop.threadId)] || state.contexts[makeCtxKey(loop.chatId, loop.threadId)].closed)) {
    stopLoop(jobKey);
    return;
  }
  const timer = setTimeout(() => {
    loopTimers.delete(jobKey);
    if (state.loops[jobKey] !== loop) return;
    if (isTopicCtx(loop.threadId) && (!state.contexts[makeCtxKey(loop.chatId, loop.threadId)] || state.contexts[makeCtxKey(loop.chatId, loop.threadId)].closed)) {
      stopLoop(jobKey);
      return;
    }
    if (drainingForRestart || activeJobs.has(jobKey) || startingJobs.has(jobKey) || getQueue(jobKey).length) return;
    const task = { id: taskSeq++, jobKey, chatId: loop.chatId, threadId: loop.threadId,
      projectKey: loop.projectKey, agentId: loop.agentId, workdir: loop.workdir,
      explicitConvId: loop.convId, prompt: t('Continue working on the goal: {goal}\nCheck the current state and what was done in previous passes. Do not repeat what is finished. Do the next concrete step and report a verifiable result. Do not claim the loop runs on its own - the bot starts the next pass.', { goal: loop.goal }),
      displayTitle: loop.goal, loopRun: true, loopRevision: loop.revision, isForumChat: Boolean(loop.threadId) };
    runNextTask(task).catch((err) => console.error('Loop pass failed:', err));
  }, Math.max(0, loop.nextAt - Date.now()));
  loopTimers.set(jobKey, timer);
}

function getQueue(jobKey) {
  if (!queues.has(jobKey)) queues.set(jobKey, []);
  return queues.get(jobKey);
}

async function deploymentStatus(watch) {
  if (watch.kind === 'github-run') {
    let projectDir = null;
    try { projectDir = getProjectDir(watch.projectKey); } catch {}
    const cwd = ghRunCwd([watch.workdir, projectDir]);
    if (!cwd && !watch.repo) throw new Error('gh run view needs a git repo cwd or -R; none found for this watch');
    const { stdout } = await execFileAsync('gh', ghRunArgs(watch), {
      cwd: cwd || PROJECTS_DIR, env: agentEnv(), timeout: 10000,
    });
    const run = JSON.parse(stdout);
    return run.status === 'completed' ? (run.conclusion || 'completed') : null;
  }
  const { stdout } = await execFileAsync('systemctl', ['show', watch.target,
    '--property=ActiveState,StateChangeTimestampMonotonic'], { timeout: 10000 });
  const props = Object.fromEntries(stdout.trim().split('\n').map((line) => line.split('=', 2)));
  if (!props.StateChangeTimestampMonotonic || props.StateChangeTimestampMonotonic === watch.initialStateChange) return null;
  return props.ActiveState === 'active' ? 'success' : props.ActiveState === 'failed' ? 'failure' : null;
}

async function registerDeploymentWatch(route, request) {
  const { kind, target, prompt } = request;
  if (kind === 'github-run') {
    if (typeof target !== 'string' || !/^[1-9][0-9]{0,19}$/.test(target)) throw new Error('GitHub run ID must be numeric.');
  } else if (kind === 'systemd-unit') {
    if (typeof target !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.@:-]{0,100}\.service$/.test(target)) throw new Error('Expected a systemd .service unit.');
  } else throw new Error('Choose github-run or systemd-unit.');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2000) throw new Error('Provide a continuation prompt of at most 2000 characters.');
  if (Object.values(state.deploymentWatches).filter((watch) => watch.jobKey === route.jobKey).length >= 4) throw new Error('At most four deployment watches per task.');
  let initialStateChange;
  if (kind === 'systemd-unit') {
    const { stdout } = await execFileAsync('systemctl', ['show', target, '--property=StateChangeTimestampMonotonic'], { timeout: 10000 });
    initialStateChange = stdout.trim().split('=')[1];
    if (!initialStateChange) throw new Error('systemd unit not found.');
  }
  const id = randomBytes(8).toString('hex');
  state.deploymentWatches[id] = {
    id, kind, target, prompt: prompt.trim(), initialStateChange,
    chatId: route.chatId, threadId: route.threadId, jobKey: route.jobKey,
    projectKey: route.projectKey, agentId: route.agentId, workdir: route.workdir,
    convId: route.convId, createdAt: Date.now(),
  };
  saveState(state);
  setImmediate(() => checkDeploymentWatches().catch((err) => console.error('Deployment check failed:', err)));
  return { id, kind, target };
}

let checkingDeploymentWatches = false;
async function checkDeploymentWatches() {
  if (checkingDeploymentWatches || drainingForRestart) return;
  checkingDeploymentWatches = true;
  try {
    for (const [id, watch] of Object.entries(state.deploymentWatches)) {
      if (isTopicCtx(watch.threadId) && (!state.contexts[makeCtxKey(watch.chatId, watch.threadId)] || state.contexts[makeCtxKey(watch.chatId, watch.threadId)].closed)) {
        delete state.deploymentWatches[id];
        saveState(state);
        continue;
      }
      if (watch.retryAt && watch.retryAt > Date.now()) continue;
      let outcome;
      try { outcome = await deploymentStatus(watch); delete watch.failures; delete watch.retryAt; }
      catch (err) {
        const b = watchBackoff(watch);
        watch.failures = b.failures; watch.retryAt = b.retryAt;
        if (b.logIt) console.error(`Deployment watch ${id} (failure #${b.failures}):`, err.message);
        continue;
      }
      if (state.deploymentWatches[id] !== watch) continue;
      if (isTopicCtx(watch.threadId) && (!state.contexts[makeCtxKey(watch.chatId, watch.threadId)] || state.contexts[makeCtxKey(watch.chatId, watch.threadId)].closed)) {
        delete state.deploymentWatches[id];
        saveState(state);
        continue;
      }
      if (!outcome) continue;
      const task = {
        id: taskSeq++, jobKey: watch.jobKey, chatId: watch.chatId, threadId: watch.threadId,
        projectKey: watch.projectKey, agentId: watch.agentId, workdir: watch.workdir,
        explicitConvId: watch.convId, displayTitle: watch.prompt,
        prompt: t('Deploy event {kind} {target} finished: {outcome}. {prompt}', { kind: watch.kind, target: watch.target, outcome, prompt: watch.prompt }),
        isForumChat: Boolean(watch.threadId),
      };
      const saved = state.jobs[watch.jobKey];
      const queued = getQueue(watch.jobKey);
      if (activeJobs.has(watch.jobKey) || startingJobs.has(watch.jobKey) || saved?.active) {
        queued.push(task);
        state.jobs[watch.jobKey] = { ...saved, active: saved?.active || activeJobs.get(watch.jobKey)?.task, queued: [...queued] };
      } else {
        state.jobs[watch.jobKey] = { active: task, queued: [...queued] };
      }
      delete state.deploymentWatches[id];
      saveState(state);
      if (state.jobs[watch.jobKey].active === task) runNextTask(task).catch((err) => console.error('Deployment wake failed:', err));
    }
  } finally { checkingDeploymentWatches = false; }
}
setInterval(() => checkDeploymentWatches().catch((err) => console.error('Deployment check failed:', err)), 20000).unref();
setImmediate(() => checkDeploymentWatches().catch((err) => console.error('Deployment check failed:', err)));

function persistJob(jobKey, active = state.jobs[jobKey]?.active || null) {
  const queued = queues.get(jobKey) || [];
  const previous = state.jobs[jobKey];
  const sameTask = active && previous?.active?.id === active.id;
  if (active || queued.length) state.jobs[jobKey] = {
    active, queued: [...queued],
    ...(sameTask && previous.statusMsgId ? { statusMsgId: previous.statusMsgId } : {}),
    ...(sameTask && previous.steer ? { steer: previous.steer } : {}),
  };
  else delete state.jobs[jobKey];
  saveState(state);
}

// The orchestrator's finished reply is kept until it is in the chat. Its tools have already run: a restart while the
// reply is being shortened sends this text and does not run the turn again.
function keepReply(task, reply) {
  task.replyKey ||= randomUUID();
  (state.pendingReplies ||= {})[task.replyKey] = reply;
  const saved = state.jobs[task.jobKey]?.active;
  if (saved?.id === task.id) saved.reported = true;
  saveStateNow();
}
function dropKeptReply(task) {
  if (!task.replyKey || !state.pendingReplies?.[task.replyKey]) return;
  delete state.pendingReplies[task.replyKey];
  saveState();
}
async function sendKeptReplies() {
  for (const [key, kept] of Object.entries(state.pendingReplies || {})) {
    try {
      const brief = await shortenReply(kept.text, { limit: kept.limit });
      const ids = await sendFormatted(kept.chatId, kept.threadId, brief.text, undefined, kept.replyToMsgId, kept.text, brief.spoken);
      if (kept.convId && ids.length) recordMsgRoutes(kept.chatId, ids, kept.convId, kept.projectKey, kept.agentId, kept.workdir, kept.jobKey);
    } catch (error) {
      console.error(JSON.stringify({ event: 'reply.restore_failed', error: redact(String(error?.message || error)).slice(0, 200) }));
      if ((kept.attempts = (kept.attempts || 0) + 1) < 3) { saveState(); continue; } // the next start tries again
    }
    delete state.pendingReplies[key];
    saveState();
  }
}

// A task that will not run: whoever delegated it gets "cancelled" with the reason instead of silence (mandate.mjs).
function reportDropped(tasks, reason) {
  for (const task of tasks) {
    if (!task?.orchestra || task.orchestra.leader) continue;
    console.log(JSON.stringify({ event: 'orchestra.task.dropped', task: task.id, project: task.projectKey, reason: reason || 'ended' }));
    recordOutcome(state.restartLog, task, 'stopped');
    orchestra.dropped(task, reason).catch((err) => console.error('Orchestra drop:', err.message));
  }
}
function dropTask(task, reason) {
  reportDropped([task], reason);
  skipUnstartedTask(task.jobKey);
}

function skipUnstartedTask(jobKey) {
  startingJobs.delete(jobKey);
  stopLoop(jobKey);
  if (drainingForRestart) {
    persistJob(jobKey, null);
    return;
  }
  const next = getQueue(jobKey).shift();
  persistJob(jobKey, next || null);
  if (next) runNextTask(next).catch((err) => console.error('Queued task failed:', err));
}

function recoverJobs() {
  // A result already handed over is not produced a second time; what waited behind it goes on.
  for (const [jobKey, saved] of Object.entries(state.jobs)) {
    if (!saved.active?.reported || saved.steer) continue;
    delete saved.active;
    if (!saved.queued?.length) delete state.jobs[jobKey];
  }
  const pending = Object.entries(state.jobs);
  state.restartLog = recordBoot(state.restartLog, state.jobs);
  for (const [jobKey, saved] of pending) {
    if (Array.isArray(saved.queued)) queues.set(jobKey, saved.queued);
  }
  for (const [jobKey, saved] of pending) {
    const task = saved.steer ? { ...saved.steer } : saved.active || getQueue(jobKey).shift();
    if (!task) continue;
    if (saved.steer) {
      task.explicitConvId ||= saved.active?.explicitConvId || null;
      if (!task.explicitConvId && !task.telegramVoice) {
        task.prompt = t('After the restart, resume the unfinished work. Check the state of the files and do not repeat what is already done. Original request: {original}\nNew instruction: {instruction}', { original: saved.active.prompt, instruction: task.prompt });
      }
    }
    if (saved.active) {
      task.resumeAfterRestart = !task.telegramVoice && Boolean(task.explicitConvId);
      task.previousStatusMsgId = saved.statusMsgId;
    }
    recordResume(state.restartLog, saved.active || task, !saved.active ? 'queue' : task.explicitConvId ? 'conversation' : 'restored');
    persistJob(jobKey, task);
    runNextTask(task).catch((err) => console.error('Recovery failed:', err));
  }
  for (const jobKey of Object.keys(state.loops)) scheduleLoop(jobKey);
  sendKeptReplies().catch((err) => console.error('Kept replies:', err));
}

function findJobById(jobId) {
  for (const job of activeJobs.values()) {
    if (job.jobId === jobId) return job;
  }
  for (const start of startingJobs.values()) {
    if (start.jobId === jobId) return start.task;
  }
  return null;
}

function getJobsInContext(chatId, threadId) {
  const out = [];
  for (const job of [...activeJobs.values(), ...startingJobs.values()]) {
    if (job.chatId === chatId && (job.threadId || 0) === (threadId || 0)) out.push(job);
  }
  return out;
}

function cleanupOwnedWorktrees(key) {
  const topic = state.contexts[key];
  const owned = topic?.ownedWorktrees || state.pendingWorktreeCleanup?.[key] || [];
  const kept = [];
  const failures = [];
  for (const item of owned) {
    const shared = Object.entries(state.contexts).some(([otherKey, ctx]) =>
      otherKey !== key && ctx.workdir === item.dir)
      || Object.values(state.workspaceDirs).includes(item.dir);
    const busy = [...activeJobs.values()].some((job) => job.cwd === item.dir)
      || [...queues.values()].some((q) => q.some((task) => task.workdir === item.dir));
    const last = !shared && !busy && fs.existsSync(item.dir) ? { branch: branchName(item.dir), head: headCommit(item.dir) } : null;
    const reason = shared ? t('the worktree is selected by another chat') : busy ? t('the task is still running') :
      removeTopicWorktree(getProjectDir(item.projectKey), item.dir);
    if (reason) {
      kept.push(item);
      failures.push(`${item.dir}: ${reason}`);
    } else if (last) rememberReclaimed(item.dir, last); // a reopened topic comes back to the same folder and dialog
  }
  if (topic) topic.ownedWorktrees = kept;
  else if (kept.length) (state.pendingWorktreeCleanup ||= {})[key] = kept;
  else if (state.pendingWorktreeCleanup) delete state.pendingWorktreeCleanup[key];
  saveState(state);
  return failures;
}

async function reportWorktreeCleanup(chatId, failures) {
  if (failures.length) await tgSend(chatId, 0,
    t('⚠️ Git worktree kept, automatic removal is unsafe:\n{failures}', { failures: escapeHtml(failures.join('\n')) }),
    { parse_mode: 'HTML' }).catch(() => {});
}

setImmediate(() => {
  for (const key of Object.keys(state.pendingWorktreeCleanup || {})) {
    reportWorktreeCleanup(Number(key.split(':')[0]), cleanupOwnedWorktrees(key))
      .catch((err) => console.error('Worktree cleanup failed:', err));
  }
});


// ---- Worktree lifecycle (src/agents/worktree-gc.mjs has the mechanics) ----
// A worktree nobody selected in a chat is removed soon after its session ends, if everything in it is committed; the branch
// stays and the folder is put back when the session continues. Other idle managed worktrees go after 6 h. Worktrees a chat has
// selected are released only when their branch is merged. Whatever holds unsaved work is never removed, only reported.
const positive = (value, fallback) => (String(value ?? '').trim() && Number(value) >= 0 ? Number(value) : fallback);
for (const name of ['ORBIT_DISK_MIN_FREE_GB', 'ORBIT_DISK_HEAVY_MIN_FREE_GB', 'ORBIT_DISK_TARGET_PERCENT', 'ORBIT_TASK_SCRATCH_GB'])
  if (ENV[name] !== undefined) process.env[name] = ENV[name]; // agents' hooks read them too
// on: clean up; list: only write to the log what would go; off: neither. New installs look at the lists first.
const DISK_CLEAN = ['on', 'off'].includes(ENV.ORBIT_DISK_CLEAN) ? ENV.ORBIT_DISK_CLEAN : 'list';
const claudeDirs = () => [...new Set([path.join(HOME, '.claude'), ...claudeSubs.subs.map((s) => s.configDir).filter(Boolean)])];
const WORKTREE_GRACE_MS = positive(ENV.ORBIT_WORKTREE_GRACE_MIN, 15) * 60e3;
const WORKTREE_REPORT_MS = positive(ENV.ORBIT_WORKTREE_REPORT_HOURS, 24) * 3600e3;
const WORKTREE_REPORT_AGAIN_MS = 7 * 24 * 3600e3;
const WORKTREE_IDLE_MS = 6 * 3600e3;
const WORKTREE_MERGED_IDLE_MS = 24 * 3600e3;
const WORKTREE_FOREIGN_IDLE_MS = 48 * 3600e3;
const DISK_POLL_MS = 5000;
const HEAVY_POLL_MS = 15_000;

// A heavy task that runs here also needs room for what it writes.
const heavyDiskOk = (room = diskRoom()) => room.free >= room.heavyMin;
const claimHeavy = (jobKey) => heavyDiskOk() && heavySlots.claim(jobKey);

// Wait for a heavy slot of this server. Like the wait for disk room: the task stays saved at the head of its queue.
async function waitForHeavySlot(task, starting, ownsStart, take) {
  for (let told = false; ;) {
    if (await take()) return true;
    if (drainingForRestart || !ownsStart()) return false;
    const room = diskRoom(), short = !heavyDiskOk(room);
    if (short) relieveDisk();
    if (short && !starting.waitsForDisk) {
      console.log(JSON.stringify({ event: 'heavy.disk_low', free: room.free, min: room.heavyMin, project: task.projectKey }));
      tgSend(task.chatId, task.threadId, t('💾 {reason} The task is queued and will start by itself when space is freed.', { reason: heavyLowText(room) })).catch(() => {});
    }
    starting.waitsForDisk = short;
    starting.latestAction = short ? heavyLowText(room) : t('Waits for other heavy tasks. Place in line: {n}', { n: 1 });
    if (!told) { told = true; console.log(JSON.stringify({ event: 'heavy.wait', project: task.projectKey })); }
    await new Promise((resolve) => setTimeout(resolve, HEAVY_POLL_MS));
  }
}

const managedWorktree = (dir) => { try { return dir.startsWith(fs.realpathSync(worktreesRoot()) + path.sep); } catch { return false; } };

// The folder of a branch the owner picked. Git may need minutes for it: the chat must not switch if it has moved on meanwhile.
async function openBranch(ctx, branch, createNew = false) {
  const dir = await selectBranch(getProjectDir(ctx.projectKey), PROJECTS_DIR, ctx.projectKey, branch, createNew);
  if (getCtx(ctx.chatId, ctx.threadId).projectKey !== ctx.projectKey) throw new Error(t('⚠️ The project changed. Open /branch again.'));
  return dir;
}

// Folders a task runs in right now.
function worktreesRunning() {
  const running = new Set(remoteHosts.pendingDirs()); // pending: work still on another host
  for (const job of activeJobs.values()) running.add(job.cwd);
  for (const start of startingJobs.values()) { running.add(start.cwd); running.add(start.task.workdir); }
  return running;
}
// Folders some running, waiting or paused work will come back to. A result waiting for review does not hold its folder:
// the review reads the branch, and a continuation puts the folder back.
function worktreesInUse() {
  const inUse = worktreesRunning();
  for (const q of queues.values()) for (const task of q) inUse.add(task.workdir);
  for (const job of Object.values(state.jobs)) for (const task of [job.active, job.steer, ...(job.queued || [])]) inUse.add(task?.workdir);
  for (const pause of Object.values(quotaPauses(state))) if (['waiting', 'pending'].includes(pause.status)) inUse.add(pause.workdir);
  return inUse;
}
const worktreeSelected = (dir) => Object.values(state.contexts).some((ctx) => ctx.workdir === dir) || Object.values(state.workspaceDirs).includes(dir);

function noteFinishedWorktree(projectKey, dir) {
  if (!managedWorktree(dir)) return;
  (state.finishedWorktrees ||= {})[dir] = { projectKey, at: Date.now() };
  saveState(state);
  setTimeout(collectWorktrees, WORKTREE_GRACE_MS + 1000).unref();
}
function rememberReclaimed(dir, { branch, head }) {
  const all = (state.reclaimedWorktrees ||= {});
  all[dir] = { branch, head, at: Date.now() };
  for (const old of Object.keys(all).sort((x, y) => all[x].at - all[y].at).slice(0, -500)) delete all[old];
  if (state.finishedWorktrees) delete state.finishedWorktrees[dir];
  saveState(state);
}

// Short of space (soon too little for a heavy task and a new copy, or ORBIT_DISK_RELIEF_GB): first copies nobody refers to, then
// clean copies of tasks that only wait (put back before they start), then build output and old scratch in the others.
// Running work, open files and uncommitted changes are never touched.
const RELIEF_IDLE_MS = 30 * 60e3;
const RELIEF_AGAIN_MS = 10 * 60e3;
const reliefNeeded = () => { const room = diskRoom(); return room.free < positive(ENV.ORBIT_DISK_RELIEF_GB, (room.min + Math.max(room.min, room.heavyMin)) / 1024 ** 3) * 1024 ** 3; };
let relieving = null, relievedAt = 0;
function relieveDisk() {
  if (!reliefNeeded() || Date.now() - relievedAt < RELIEF_AGAIN_MS) return relieving;
  relievedAt = Date.now();
  relieving = (async () => {
    await collectWorktrees();
    const trees = () => ['_root', ...listProjects()].flatMap((projectKey) => {
      const base = getProjectDir(projectKey);
      return worktreeList(base).filter((tree) => managedWorktree(tree.dir) && !worktreeSelected(tree.dir)).map((tree) => ({ ...tree, base }));
    });
    for (const held of [false, true]) {
      for (const tree of trees()) {
        if (!reliefNeeded()) return;
        const skip = () => worktreeSelected(tree.dir) || (held ? worktreesRunning() : worktreesInUse()).has(tree.dir);
        if (skip() || worktreeIdleMs(tree.dir) < RELIEF_IDLE_MS) continue;
        const result = await reclaimWorktree(tree.base, tree.dir, { kept: skip });
        if (!result.removed) continue;
        rememberReclaimed(tree.dir, result);
        console.log(`Worktree released (low disk${held ? ', task waits' : ''}): ${tree.dir}`);
      }
    }
    for (const tree of trees()) {
      if (!reliefNeeded()) return;
      if (worktreeIdleMs(tree.dir) < RELIEF_IDLE_MS) continue;
      const pruned = await tidyWorktree(tree.dir, { deps: false, olderMs: 6 * 3600e3, kept: () => worktreesRunning().has(tree.dir) });
      if (pruned.names.length) console.log(`Scratch removed (low disk): ${tree.dir}: ${pruned.names.join(', ')}`);
    }
  })().catch((err) => console.error('Disk relief failed:', err.message)).finally(() => { relieving = null; });
  return relieving;
}

// A copy that has to stay loses what can be made again: scratch, frames, build output, node_modules. Code and everything git sees stay.
const DISK_REMOVED = path.join(DATA_DIR, 'disk-removed.jsonl'); // what the regular cleanup took away, by name
const tidiedAt = new Map(); // counting a large copy takes many disk reads: the sweep looks at each once in six hours
async function tidyKept(dir, kept) {
  if (DISK_CLEAN === 'off') return;
  tidiedAt.set(dir, Date.now());
  const dry = DISK_CLEAN === 'list', { bytes, names } = await tidyWorktree(dir, { dry, kept });
  if (!dry && names.length) fs.appendFileSync(DISK_REMOVED, `${JSON.stringify({ at: new Date().toISOString(), what: 'copy', path: dir, names, bytes })}\n`, { mode: 0o600 });
  if (bytes > 1024 ** 2) console.log(`${dry ? 'Would tidy' : 'Tidied'} worktree: ${dir}: ${formatGb(bytes)}: ${names.slice(0, 8).join(', ')}`);
}

// A running task that fills its scratch folder hears about it itself. Without a live channel (Codex, agy) only the log knows.
const scratchTold = new Map();
let weighing = false;
async function watchScratch() {
  const budget = scratchBudget();
  if (weighing || !budget) return;
  weighing = true;
  try {
    const jobs = [...activeJobs.values()].filter((job) => managedWorktree(job.cwd));
    for (const dir of scratchTold.keys()) if (!jobs.some((job) => job.cwd === dir)) scratchTold.delete(dir);
    for (const job of jobs) {
      const memo = scratchTold.get(job.cwd) || {}, before = memo.told || 0;
      const text = scratchNotice(await scratchSize(job.cwd), budget, memo);
      scratchTold.set(job.cwd, memo);
      if (!text || activeJobs.get(job.jobKey) !== job) continue;
      const sent = !job.receivedFirstResult && job.injectLiveMessage(text, null, { system: true });
      if (!sent) memo.told = before; // asked again at the next look
      if (sent || !memo.logged) console.log(JSON.stringify({ event: 'scratch.over_budget', dir: job.cwd, sent: Boolean(sent) }));
      memo.logged = true;
    }
  } catch (err) { console.error('Scratch watch:', err.message); }
  finally { weighing = false; }
}

// Once a day, in a process of its own: old entries of /tmp our tasks made, and journals of sessions silent for days.
const CLEAN_AGAIN_MS = 24 * 3600e3;
let cleaning = false;
function cleanShared() {
  if (cleaning || DISK_CLEAN === 'off' || clientMode() || drainingForRestart || Date.now() - (state.diskCleanAt || 0) < CLEAN_AGAIN_MS) return;
  cleaning = true;
  const args = ['-n', '19', process.execPath, path.join(BOT_DIR, 'scripts', 'disk-clean.mjs'), 'tmp', 'journals', '--brief', ...(DISK_CLEAN === 'on' ? ['--apply'] : []),
    '--cache', path.join(DATA_DIR, 'tmp-names.json'), '--log', DISK_REMOVED, '--keep-days', String(positive(ENV.ORBIT_JOURNAL_KEEP_DAYS, 90)), '--projects', PROJECTS_DIR, ...claudeDirs().flatMap((dir) => ['--claude', dir])];
  execFile('nice', args, { timeout: 2 * 3600e3, maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
    cleaning = false;
    if (err) console.error('Disk cleanup:', err.message.slice(0, 500));
    if (out?.trim()) console.log(out.trim());
    state.diskCleanAt = Date.now();
    saveState(state);
  });
}
async function unpackJournal(convId) {
  for (const dir of claudeDirs()) {
    try { if (await restoreJournal(dir, convId)) console.log(JSON.stringify({ event: 'journal.unpacked', convId })); }
    catch (err) { console.error('Journal unpacking:', err.message); } // the archive stays
  }
}

// Hourly record of what fills the disk; /status shows the growth, the owner is warned a day ahead.
const DISK_HISTORY = path.join(DATA_DIR, 'disk-history.jsonl');
const diskWatched = () => !clientMode() && ENV.ORBIT_DISK_WATCH !== '0';
// Fuller than the target (80 %): said once, and again at every further 5 %. The last hourly sample names what is large.
async function warnFull() {
  if (!diskWatched()) return;
  const memo = (state.diskWatch ||= {}), before = memo.full;
  const warning = fullWarning(diskRoom(), readHistory(DISK_HISTORY), memo);
  if (warning && (await tgSend(OWNER_ID, 0, warning.text).catch(() => null))?.message_id) memo.full = warning.step;
  if (memo.full !== before) saveState(state);
}
let sampling = false;
async function watchDisk() {
  await warnFull();
  if (sampling || !diskWatched() || Date.now() - (readHistory(DISK_HISTORY).at(-1)?.at || 0) < 55 * 60e3) return;
  sampling = true;
  try {
    const history = await sampleDisk(DISK_HISTORY, diskParts({ worktrees: worktreesRoot(), projects: PROJECTS_DIR }));
    const memo = (state.diskWatch ||= {});
    const before = memo.warned;
    const text = diskWarning(history, diskRoom().min, memo);
    if (text && (await tgSend(OWNER_ID, 0, text).catch(() => null))?.message_id) memo.warned = true;
    if (memo.warned !== before) saveState(state);
  } catch (err) { console.error('Disk watch:', err.message); }
  finally { sampling = false; }
}

// Worktrees of finished sessions. With little disk space left the grace period is skipped.
let collecting = null;
function collectWorktrees() {
  collecting ||= (async () => {
    for (const [dir, { projectKey, at }] of Object.entries(state.finishedWorktrees || {})) {
      if (!fs.existsSync(dir) || worktreeSelected(dir)) { delete state.finishedWorktrees[dir]; continue; }
      if (worktreesInUse().has(dir) || (Date.now() - at < WORKTREE_GRACE_MS && diskRoom().ok)) continue;
      const result = await reclaimWorktree(getProjectDir(projectKey), dir, { kept: () => worktreesInUse().has(dir) || worktreeSelected(dir) });
      if (result.removed) { rememberReclaimed(dir, result); console.log(`Worktree removed (session finished): ${dir}`); }
      else if (result.state !== 'busy' || Date.now() - at > WORKTREE_IDLE_MS) { // the slow sweep and the report take over
        delete state.finishedWorktrees[dir];
        console.log(`Worktree kept: ${dir}: ${result.reason}`);
        if (['dirty', 'local', 'detached'].includes(result.state)) await tidyKept(dir, () => worktreesInUse().has(dir) || worktreeSelected(dir));
      }
    }
    saveState(state);
  })().catch((err) => console.error('Worktree cleanup failed:', err.message)).finally(() => { collecting = null; });
  return collecting;
}

let sweeping = false;
async function sweepManagedWorktrees() {
  if (sweeping) return;
  sweeping = true;
  try {
    const stale = [];
    for (const projectKey of ['_root', ...listProjects()]) {
      const base = getProjectDir(projectKey);
      for (const tree of worktreeList(base)) {
        if (!managedWorktree(tree.dir) || !worktreeSelected(tree.dir) || worktreesInUse().has(tree.dir)) continue;
        if (!isMergedIntoDefault(base, tree.branch) || worktreeIdleMs(tree.dir) <= WORKTREE_MERGED_IDLE_MS) continue;
        const result = await reclaimWorktree(base, tree.dir, { kept: () => worktreesInUse().has(tree.dir) });
        if (!result.removed) continue;
        rememberReclaimed(tree.dir, result);
        console.log(`Worktree released (merged): ${tree.dir}`);
      }
      const keep = (dir) => worktreesInUse().has(dir) || worktreeSelected(dir);
      const { removed, skipped } = await sweepWorktrees(base, { keep, idleMs: WORKTREE_IDLE_MS });
      for (const r of removed) { rememberReclaimed(r.dir, r); console.log(`Worktree removed (idle): ${r.dir}`); }
      for (const sk of skipped) console.log(`Worktree kept: ${sk.dir}: ${sk.reason}`);
      // Opt-in: these folders were created by someone else, so an install without the setting never deletes them.
      if (ENV.AGY_FOREIGN_WORKTREE_SWEEP === '1') {
        // Safety net for worktrees agents create on their own (e.g. PROJECTS_DIR/<name>-x, .claude/worktrees).
        const foreign = await sweepWorktrees(base, { keep, idleMs: WORKTREE_FOREIGN_IDLE_MS, scope: 'foreign' });
        for (const r of foreign.removed) console.log(`Foreign worktree removed (clean, pushed, idle): ${r.dir}`);
        for (const sk of foreign.skipped) console.log(`Foreign worktree kept: ${sk.dir}: ${sk.reason}`);
      }
      for (const tree of worktreeList(base)) {
        // Left by earlier tasks, or selected in a chat where nothing has run for hours.
        if (managedWorktree(tree.dir) && worktreeIdleMs(tree.dir) > WORKTREE_IDLE_MS && Date.now() - (tidiedAt.get(tree.dir) || 0) > WORKTREE_IDLE_MS) await tidyKept(tree.dir, () => worktreesInUse().has(tree.dir));
        if (managedWorktree(tree.dir) && !worktreesInUse().has(tree.dir) && worktreeIdleMs(tree.dir) > WORKTREE_REPORT_MS) stale.push({ ...tree, projectKey, base });
      }
    }
    await reportStaleWorktrees(stale);
    const expired = await expireArchives({ keepMs: positive(ENV.ORBIT_ARCHIVE_KEEP_DAYS, 30) * 24 * 3600e3 });
    if (expired) console.log(`Expired archives of removed worktrees deleted: ${expired}`);
  } finally { sweeping = false; }
}

// Old worktrees that cannot be removed: one message to the owner, the same folder again only after a week.
async function reportStaleWorktrees(trees) {
  const seen = (state.worktreeReports ||= {});
  for (const dir of Object.keys(seen)) if (!fs.existsSync(dir)) delete seen[dir];
  const rows = [];
  for (const tree of trees) {
    if (Date.now() - (seen[tree.dir] || 0) < WORKTREE_REPORT_AGAIN_MS) continue;
    const { state: kind, reason } = await inspectWorktree(tree.base, tree.dir);
    if (['dirty', 'local', 'detached', 'busy'].includes(kind)) // busy: a forgotten background process outlived its session
      rows.push({ ...tree, reason, size: await folderSize(tree.dir) || 0, hours: Math.floor(worktreeIdleMs(tree.dir) / 3600e3) });
  }
  if (!rows.length) return;
  rows.sort((a, b) => b.size - a.size);
  const shown = rows.slice(0, 12); // the rest is reported by the next sweep
  const lines = shown.map((r) => t('• <b>{project}</b> · <code>{branch}</code> · {size} · idle {hours} h\n{reason}\n<code>{dir}</code>', {
    project: escapeHtml(getProjectLabel(r.projectKey)), branch: escapeHtml(r.branch), size: r.size ? formatGb(r.size) : '?', hours: r.hours, reason: escapeHtml(r.reason), dir: escapeHtml(r.dir) }));
  const sent = await tgSend(OWNER_ID, 0, `${t('🧹 Old working copies I did not remove. Commit what is needed, stop forgotten processes, or delete them yourself.')}\n\n${lines.join('\n\n')}`, { parse_mode: 'HTML' }).catch(() => null);
  if (!sent?.message_id) return;
  for (const r of shown) seen[r.dir] = Date.now();
  saveState(state);
}

// Wait until a new working copy fits on the disk. The task stays saved as the head of its queue, so /stop and a restart work as usual.
const diskTold = new Set();
async function waitForDiskRoom(task, starting, ownsStart) {
  const chat = makeCtxKey(task.chatId, task.threadId);
  for (let round = 0; ; round++) {
    let room = diskRoom();
    if (!room.ok && round % 12 === 0) { await collectWorktrees(); await relieveDisk(); room = diskRoom(); }
    if (drainingForRestart || !ownsStart()) return false;
    if (room.ok) { diskTold.clear(); return true; }
    starting.latestAction = diskLowText(room);
    starting.waitsForDisk = true;
    if (!diskTold.has(chat)) {
      diskTold.add(chat);
      console.log(JSON.stringify({ event: 'worktree.disk_low', free: room.free, min: room.min, project: task.projectKey }));
      await tgSend(task.chatId, task.threadId, t('💾 {reason} The task is queued and will start by itself when space is freed.', { reason: diskLowText(room) })).catch(() => {});
    }
    await new Promise((resolve) => setTimeout(resolve, DISK_POLL_MS));
  }
}

// A backlog continuation checks its branch before it is queued, so the folder must be back by then.
async function restoreWorkdir(base, dir) {
  const projectKey = path.basename(path.dirname(dir));
  const saved = reclaimedInfo(base, projectKey, dir);
  if (!saved) return;
  await restoreWorktree(base, dir, saved);
  delete state.reclaimedWorktrees?.[dir];
  noteFinishedWorktree(projectKey, dir); // removed again if nothing runs there
}

// The folder a task runs in: creates the worktree a queued task was promised, puts back one removed after the session ended.
// Returns null when the start was cancelled meanwhile.
async function taskWorkspace(task, base, starting, ownsStart) {
  if (task.workdir) await worktreeSettled(task.workdir);
  const saved = task.needsWorktree ? null : reclaimedInfo(base, task.projectKey, task.workdir);
  while (task.needsWorktree || saved) {
    if (!await waitForDiskRoom(task, starting, ownsStart)) {
      if (ownsStart()) startingJobs.delete(task.jobKey); // restart: state.jobs keeps the task
      return null;
    }
    try {
      if (saved) {
        const dir = await restoreWorktree(base, task.workdir, saved);
        delete state.reclaimedWorktrees?.[task.workdir];
        console.log(`Worktree restored: ${dir}`);
      } else {
        const dir = await createTopicWorktree(registeredWorktree(base, task.workdir) || base, PROJECTS_DIR, task.projectKey, {
          text: task.prompt,
          cancelled: () => !ownsStart() || drainingForRestart,
          onProgress: (percent) => { starting.latestAction = t('Preparing a working copy: {percent}%', { percent }); },
        });
        if (!ownsStart() || (!dir && drainingForRestart)) { // stopped or restarting while git worked
          if (dir) noteFinishedWorktree(task.projectKey, dir);
          else if (ownsStart()) startingJobs.delete(task.jobKey); // state.jobs keeps the task
          return null;
        }
        task.workdir = dir || task.workdir;
        delete task.needsWorktree;
      }
    } catch (err) { if (err.code === 'DISK_LOW') continue; throw err; }
    if (!ownsStart()) return null;
    persistJob(task.jobKey, task);
    break;
  }
  if (!ownsStart()) return null;
  return registeredWorktree(base, task.workdir) || base;
}

// Codex works in a sandbox of its own folder and commits through the bot, only in a copy and branch of its own (agent-commit.mjs).
const codexSandboxed = (agent) => agent.id === 'codex' && !agent.claudeFramework;
// Is a session in this folder the one the chat continues? The copy made for a Codex session is, though nobody selected it.
function contextHolds(ctx, agent, base, cwd) {
  const dir = getCtxWorkdir(ctx);
  return dir === cwd || (codexSandboxed(agent) && !ctx.convId && dir === registeredWorktree(base, base) && managedWorktree(cwd));
}
// The main copy of the project if the project is one; null for the projects folder, a plain folder or a repository without commits.
function sharedCheckout(base) {
  if (base === PROJECTS_DIR) return null;
  const main = worktreeList(base)[0]?.dir;
  return main && main === fs.realpathSync(base) && headCommit(base) ? main : null;
}
// A new Codex task never starts in the shared folder of the project; a message to an older session goes where that session works.
function placeCodexTask(task, agent, base, ctx) {
  if (!codexSandboxed(agent) || task.needsWorktree || task.freshRetry || task.orchestra?.leader) return;
  const shared = sharedCheckout(base);
  if (!shared) return;
  const own = (dir) => Boolean(dir) && (registeredWorktree(base, dir) || (reclaimedInfo(base, task.projectKey, dir) ? dir : shared)) !== shared;
  const resumed = task.explicitConvId;
  if (own(task.workdir)) { // a second new session beside a running one gets a copy made from that one's branch
    if (!resumed && !task.orchestra?.backlogRun && findOtherJobInSameCwd(task.jobKey, task.workdir)) task.needsWorktree = true;
    return;
  }
  const known = resumed ? state.history[`${task.projectKey}:${agent.id}`]?.find((c) => c.id === resumed)?.workdir
    : !task.orchestra && !task.preserveMainConv && !task.jobKeyOverride && ctx.projectKey === task.projectKey && ctx.agentId === agent.id ? getCtxWorkdir(ctx) : null;
  if (own(known)) task.workdir = known;
  else if (!resumed) task.needsWorktree = true;
}

const sweepSafely = () => sweepManagedWorktrees().catch((err) => console.error('Worktree sweep failed:', err.message));
// Copies a crash or a restart left half-made: they look like worktrees with every file deleted, so the sweep would keep them.
discardUnfinishedWorktrees().then((dirs) => { for (const dir of dirs) console.log(`Unfinished worktree removed: ${dir}`); })
  .catch((err) => console.error('Unfinished worktrees:', err.message));
setTimeout(sweepSafely, 15000).unref();
setInterval(sweepSafely, 30 * 60e3).unref();
setInterval(collectWorktrees, 2 * 60e3).unref();
setInterval(relieveDisk, 2 * 60e3).unref();
setInterval(watchScratch, 5 * 60e3).unref();
setTimeout(cleanShared, 10 * 60e3).unref();
setInterval(cleanShared, 30 * 60e3).unref();
setTimeout(watchDisk, 90_000).unref();
setInterval(watchDisk, 10 * 60e3).unref(); // samples once an hour, also across restarts

function clearQueuedTasksInContext(chatId, threadId) {
  for (const [key, loop] of Object.entries(state.loops)) {
    if (loop.chatId === chatId && (loop.threadId || 0) === (threadId || 0)) stopLoop(key);
  }
  for (const [key, q] of queues) {
    const remaining = q.filter(task => {
      const keep = task.chatId !== chatId || (task.threadId || 0) !== (threadId || 0);
      if (!keep) { cancelTelegramVoice(task); reportDropped([task], 'topic'); }
      return keep;
    });
    if (remaining.length) queues.set(key, remaining);
    else queues.delete(key);
  }
}

function stopJobsInContext(chatId, threadId) {
  clearQueuedTasksInContext(chatId, threadId);
  let n = 0;
  for (const job of getJobsInContext(chatId, threadId)) {
    if (stopJob(job.jobKey, true)) n++;
  }
  return n;
}

function findQueuedTaskById(taskId) {
  for (const [jobKey, q] of queues.entries()) {
    const idx = q.findIndex((t) => t.id === taskId);
    if (idx !== -1) return { jobKey, q, idx, task: q[idx] };
  }
  return null;
}

function findOtherJobInSameCwd(jobKey, cwd) {
  for (const [k, job] of activeJobs.entries()) {
    if (k !== jobKey && job.cwd === cwd) return job;
  }
  return null;
}

function stopJob(jobKey, clearQueue = true) {
  if (clearQueue) {
    for (const task of queues.get(jobKey) || []) cancelTelegramVoice(task);
    reportDropped(queues.get(jobKey) || [], 'stopped');
    queues.delete(jobKey);
    stopLoop(jobKey);
  }
  const job = activeJobs.get(jobKey);
  if (!job && clearQueue && limitHeld.has(jobKey)) { // an explicit stop also ends a pause for the limit
    reportDropped([limitHeld.get(jobKey)], 'stopped');
    releaseLimitHold(jobKey);
    persistJob(jobKey, null);
    scheduleLimitSummary(500);
    return true;
  }
  if (!job) {
    const start = startingJobs.get(jobKey);
    if (!start) return false;
    cancelTelegramVoice(start.task);
    start.closeStatus?.();
    dropTask(start.task, 'stopped');
    return true;
  }
  job.stopped = true;
  if (job.steerTask) cancelTelegramVoice(job.steerTask);
  persistJob(jobKey, null);
  if (!job.steerKillTimer && !job.finishing) {
    signalJob(job, 'SIGTERM');
    job.stopKillTimer ??= setTimeout(() => signalJob(job, 'SIGKILL'), 3000);
    job.stopKillTimer.unref();
  }
  return true;
}

function stopAllJobs() {
  for (const key of Object.keys(state.loops)) stopLoop(key);
  for (const q of queues.values()) { for (const task of q) cancelTelegramVoice(task); reportDropped(q, 'stopped'); }
  queues.clear();
  let count = 0;
  for (const k of [...activeJobs.keys(), ...startingJobs.keys()]) {
    if (stopJob(k, true)) count++;
  }
  state.jobs = {};
  saveState(state);
  return count;
}

const STEER_GRACE_MS = 250;

function signalJob(job, signal) {
  try {
    if (job.processGroup && job.child.pid) process.kill(-job.child.pid, signal);
    else job.child.kill(signal); // Warm AGY owns its process group and fences by turn.
  } catch {}
}

const replacesDelegated = (old, next) => ['watchId', 'backlogRun'].some((key) => old.orchestra?.[key] !== next.orchestra?.[key]);
function triggerSteer(jobKey, task) {
  if (drainingForRestart) return false;
  const job = activeJobs.get(jobKey);
  const start = startingJobs.get(jobKey);
  if ((!job && !start) || job?.stopped || job?.steered || job?.finishing) return false;
  if ((job?.task || start?.task)?.button) return false; // a new instruction waits and runs on an ordinary account
  const q = getQueue(jobKey);
  const idx = q.findIndex((t) => t.id === task.id);
  if (idx !== -1) q.splice(idx, 1);
  if (start) {
    cancelTelegramVoice(start.task);
    if (replacesDelegated(start.task, task)) reportDropped([start.task], 'replaced');
    start.closeStatus?.();
    startingJobs.delete(jobKey);
    task.fastSteer = true;
    persistJob(jobKey, task);
    runNextTask(task).catch((err) => console.error('Steered startup failed:', err));
    return true;
  }
  if (job.canInjectLive?.() && job.activeBgTaskIds?.size > 0 && !task.audioPath && !task.telegramVoice) {
    persistJob(jobKey, job.task);
    if (job.injectLiveMessage(task.prompt, task.displayTitle)) {
      const route = agentFileRoutes.get(job.fileToken);
      if (route && task.foreign) route.foreign = true; // from here the turn carries forwarded text
      if (route?.ownerAsked && ownerTurn(task)) route.ownerWords = [...(route.ownerWords || []), ...(task.ownerWords || [])];
      return 'injected';
    }
  }
  job.steered = true;
  job.steerTask = task;
  persistJob(jobKey, job.task);
  state.jobs[jobKey].steer = task;
  saveState(state);
  // Revoke tool callbacks immediately; the next turn takes the lane only after CLI teardown.
  agentFileRoutes.delete(job.fileToken);
  signalJob(job, 'SIGTERM');
  job.steerKillTimer = setTimeout(() => signalJob(job, 'SIGKILL'), STEER_GRACE_MS);
  job.steerKillTimer.unref();
  return true;
}

// --- Forum Topic auto-provisioning ---
function topicDeepLink(chatId, threadId) {
  const s = String(chatId || '');
  if (!s.startsWith('-100') || !threadId) return null;
  return `https://t.me/c/${s.slice(4)}/${threadId}`;
}

function nextParallelTopicTitle(chatId, projectKey, hint = '') {
  const label = getProjectLabel(projectKey);
  const cleanHint = (hint || '').replace(/^[🎤🖼📎]\s*/u, '').replace(/\s+/g, ' ').trim();
  if (cleanHint && cleanHint.length >= 3 && !langData('bot.genericHint', /^Voice$|^Photo$|^File$/i).test(cleanHint)) {
    const short = cleanHint.length > 28 ? `${cleanHint.slice(0, 27)}…` : cleanHint;
    return `⚡ ${label} · ${short}`.slice(0, 128);
  }
  const existing = Object.values(state.contexts)
    .filter((c) => c.chatId === chatId && c.threadId > 1 && c.projectKey === projectKey)
    .length;
  return `⚡ ${label} · #${existing + 1}`.slice(0, 128);
}

async function createProjectTopic(chatId, projectKey, customTitle = '', opts = {}) {
  if (opts.workdir) await restoreWorkdir(getProjectDir(projectKey), opts.workdir).catch(() => {});
  // Checked before the Telegram topic exists: a temporary topic without its own worktree would edit the shared folder.
  if (opts.isTemp && worktreeList(getProjectDir(projectKey)).length) {
    const room = diskRoom();
    if (!room.ok) { void collectWorktrees(); throw new Error(diskLowText(room)); }
  }
  const label = getProjectLabel(projectKey);
  const name = (customTitle || (projectKey === '_root' ? t('📁 General (projects)') : `📂 ${label}`)).slice(0, 128);
  const topic = await tg('createForumTopic', { chat_id: chatId, name });
  const threadId = topic.message_thread_id;
  const key = makeCtxKey(chatId, threadId);
  let ownedWorktree = null;
  let worktreeError = null;
  if (opts.isTemp) {
    try {
      ownedWorktree = await createTopicWorktree(
        registeredWorktree(getProjectDir(projectKey), opts.workdir) || getProjectDir(projectKey),
        PROJECTS_DIR, projectKey
      );
    } catch (err) { worktreeError = err.message; }
  }
  state.contexts[key] = {
    chatId,
    threadId,
    projectKey,
    agentId: opts.agentId || DEFAULT_AGENT,
    convId: null,
    models: opts.models ? { ...opts.models } : {},
    efforts: opts.efforts ? { ...opts.efforts } : {},
    workdir: ownedWorktree || opts.workdir || null,
    ownedWorktrees: ownedWorktree ? [{ projectKey, dir: ownedWorktree }] : [],
    title: name,
    isTemp: Boolean(opts.isTemp),
    closed: false,
  };
  saveState(state);
  if (worktreeError) await tgSend(chatId, threadId, t('⚠️ A separate worktree was not created: {worktreeError}. The topic works in the shared folder; do not run parallel edits.', { worktreeError: escapeHtml(worktreeError) }), { parse_mode: 'HTML' }).catch(() => {});

  if (!opts.silent) {
    const ctx = getCtx(chatId, threadId);
    const menu = mainMenuPayload(ctx, true);
    const note = opts.isTemp
      ? t('⚡ Temporary topic for project <b>{label}</b>.{branchNote}\nWhen you are done, press <b>🗑 Delete topic</b> (the history is kept in /chats; the Git branch stays).\n\n', { label: escapeHtml(label), branchNote: ownedWorktree ? t('\n🌿 Separate branch: <code>{ownedWorktree}</code> (from HEAD, without the uncommitted changes of the source folder).', { ownedWorktree: escapeHtml(branchName(ownedWorktree)) }) : '' })
      : t('✅ The topic is linked to project <b>{label}</b>.\n\n', { label: escapeHtml(label) });
    await tgSend(chatId, threadId, `${note}${menu.text}`, {
      parse_mode: 'HTML',
      reply_markup: menu.reply_markup,
    }).catch(() => {});
  }
  return { threadId, name, url: topicDeepLink(chatId, threadId) };
}

// Forget a saved topic context whose Telegram topic is gone (same bookkeeping as /deltopic).
function dropTopicContext(key) {
  const ctx = state.contexts[key];
  if (!ctx) return false;
  stopJobsInContext(ctx.chatId, ctx.threadId);
  if (ctx.ownedWorktrees?.length) (state.pendingWorktreeCleanup ||= {})[key] = ctx.ownedWorktrees;
  if (state.orchestra.chatId === ctx.chatId && state.orchestra.threadId === ctx.threadId) orchestra.disable();
  delete state.contexts[key];
  delete state.pendingAction[key];
  saveState(state);
  try { cleanupOwnedWorktrees(key); } catch {}
  return true;
}

// Ask Telegram whether each saved topic of this chat still exists. A deleted topic answers
// "message thread not found"; any other error (network, rights, closed topic) keeps the context.
async function pruneDeletedTopics(chatId) {
  const removed = [];
  for (const [key, c] of Object.entries(state.contexts)) {
    if (c.chatId !== chatId || !(c.threadId > 1) || c.closed) continue;
    try {
      await tg('sendChatAction', { chat_id: chatId, message_thread_id: c.threadId, action: 'typing' });
    } catch (err) {
      if (isDeletedTopicError(err) && dropTopicContext(key)) removed.push(c.title || `thread ${c.threadId}`);
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  return removed;
}

// One-off: AGY_PURGE_TOPIC_THREADS="chatId:threadId,..." removes those saved contexts once at startup.
function purgeConfiguredTopics() {
  const done = (state.purgedTopics ||= []);
  let changed = false;
  for (const { chatId, threadId } of parsePurgeSpec(ENV.AGY_PURGE_TOPIC_THREADS)) {
    const mark = `${chatId}:${threadId}`;
    if (done.includes(mark)) continue;
    const key = makeCtxKey(chatId, threadId);
    if (state.contexts[key]) dropTopicContext(key);
    done.push(mark); changed = true;
  }
  if (changed) saveState(state);
}

// At startup: apply the one-off purge list, then forget contexts of topics deleted while the bot was away.
function startupTopicCleanup() {
  if (CLIENT) return;
  purgeConfiguredTopics();
  const chats = [...new Set(Object.values(state.contexts).filter((c) => c.chatId < 0 && c.threadId > 1).map((c) => c.chatId))];
  (async () => {
    for (const chatId of chats) {
      const removed = await pruneDeletedTopics(chatId).catch(() => []);
      if (removed.length) console.error(`Forgot ${removed.length} deleted topic(s) in a chat`);
    }
  })();
}

function syncPlan(chatId) {
  const bound = new Set(Object.values(state.contexts)
    .filter((c) => c.chatId === chatId && c.threadId > 1 && !c.isTemp).map((c) => c.projectKey));
  const { wanted, skippedService } = topicCandidates(listProjects(),
    { exclude: parseList(ENV.AGY_SYNC_EXCLUDE), include: parseList(ENV.AGY_SYNC_INCLUDE) });
  return { toCreate: wanted.filter((p) => !bound.has(p)), existing: wanted.filter((p) => bound.has(p)), skippedService };
}

// Step 1: clean up deleted topics and show what would be created; nothing is created without the button.
async function previewProjectTopics(chatId, threadId) {
  let chatInfo;
  try { chatInfo = await tg('getChat', { chat_id: chatId }); }
  catch (err) { await tgSend(chatId, threadId, t('❌ Could not check the chat: {message}', { message: err.message })); return; }
  if (!chatInfo.is_forum) return syncProjectTopics(chatId, threadId);
  const removed = await pruneDeletedTopics(chatId);
  const plan = syncPlan(chatId);
  const lines = [t('🗂 <b>Topic sync</b>'), ''];
  if (removed.length) lines.push(t('🧹 Forgot deleted topics ({count}): {list}\n', { count: removed.length, list: escapeHtml(removed.join(', ')) }));
  if (plan.skippedService.length) lines.push(t('🙈 Service folders without a topic: {list}\n', { list: escapeHtml(plan.skippedService.join(', ')) }));
  if (!plan.toCreate.length) {
    lines.push(t('No new topics needed.'));
    await tgSend(chatId, threadId, lines.join('\n'), { parse_mode: 'HTML' });
    return;
  }
  lines.push(t('Will be created ({count}):\n{list}', { count: plan.toCreate.length, list: plan.toCreate.map((p) => `• ${escapeHtml(getProjectLabel(p))}`).join('\n') }));
  await tgSend(chatId, threadId, lines.join('\n'), { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[
    { text: t('✅ Create'), callback_data: 'sync_topics_go' }, { text: t('✖️ Cancel'), callback_data: 'sync_topics_no' },
  ]] } });
}

async function syncProjectTopics(chatId, threadId) {
  let chatInfo;
  try {
    chatInfo = await tg('getChat', { chat_id: chatId });
  } catch (err) {
    await tgSend(chatId, threadId, t('❌ Could not check the chat: {message}', { message: err.message }));
    return;
  }
  if (!chatInfo.is_forum) {
    await tgSend(
      chatId,
      threadId,
      t('ℹ️ This chat is not a group with topics.\n\nTo work on projects in separate topics:\n1. Create a private group and enable <b>Topics</b> in its settings.\n2. Add me as an admin with the <b>Manage Topics</b> right.\n3. Send <code>/sync</code> - I will create topics for all projects myself.'),
      { parse_mode: 'HTML' }
    );
    return;
  }

  await pruneDeletedTopics(chatId);
  const { toCreate, existing } = syncPlan(chatId);
  const boundProjects = new Set(existing);
  const wanted = [...toCreate, ...existing];
  const created = [];
  const skipped = [];
  const failed = [];

  for (const proj of wanted) {
    if (boundProjects.has(proj)) {
      skipped.push(getProjectLabel(proj));
      continue;
    }
    try {
      const res = await createProjectTopic(chatId, proj);
      created.push(res.name);
      await new Promise((r) => setTimeout(r, 350));
    } catch (err) {
      failed.push(`${getProjectLabel(proj)}: ${err.message}`);
    }
  }

  const lines = [t('🗂 <b>Topic sync finished</b>'), ''];
  if (created.length) lines.push(t('✅ <b>Created ({count}):</b>\n{list}', { count: created.length, list: created.map((n) => `• ${escapeHtml(n)}`).join('\n') }));
  if (skipped.length) lines.push(t('\n↩️ <b>Already existed ({count}):</b> {list}', { count: skipped.length, list: escapeHtml(skipped.join(', ')) }));
  if (failed.length) {
    lines.push(t('\n❌ <b>Errors:</b>\n{list}', { list: failed.map((f) => `• ${escapeHtml(f)}`).join('\n') }));
    lines.push(t('\n<i>Check that the bot is a group admin with the "Manage Topics" right.</i>'));
  }
  await tgSend(chatId, threadId, lines.join('\n'), { parse_mode: 'HTML' });
}

// --- UI Payloads ---
// /usage: the subscription windows, calibrated capacity, spend tops and the forecast (usage-report.mjs); plain text, owner only.
async function subscriptionUsageText() {
  try {
    await usageLogins.refresh();
    const live = liveSettings ? liveUsageLines(state.usage, liveSettings) : [];
    const codex = !CLIENT ? await codexMeter.read() : null;
    const spare = manualAccounts();
    const report = usageReportText(usageSnapshot(ordinaryUsageService(), { workLabel: usageWorkLabel, deferred: usageHooks.deferred() }), { tz: QUOTA_TZ, codex, agy: agyBin() ? agyMeter.peek() : undefined });
    const order = claudePool.priority();
    const accounts = !claudePool.multi ? '' : `\n\n${order.length ? t('🔑 New Claude sessions: {order}', { order: order.join(' → ') }) : t('🔑 New Claude sessions: balanced by load')}`;
    // Plain text message. The main account is already above: only the reserve gets a line of its own here.
    const reserve = spare ? `\n${t('Main account: {account} (the figures above).', { account: spare.primary })}\n${limitText(spare.reserve)}${manualNote() ? `\n${manualNote()}` : ''}` : '';
    return `${(live.length ? `${report}\n\n🎙 GPT-Live\n${live.join('\n')}` : report).slice(0, 3900 - accounts.length - reserve.length)}${accounts}${reserve}`;
  }
  catch (err) { console.error('Usage report:', err); return t('The usage report is unavailable: {error}', { error: String(err?.message || err).slice(0, 120) }); }
}
// Which Claude account new sessions spend first; applies at once and is kept in the state.
const priorityButtons = () => {
  if (claudePool.enabled.length < 2) return [];
  const first = claudePool.priority()[0] || null;
  const button = (id, label) => ({ text: `${id === first ? '✅ ' : ''}${label}`, callback_data: `subprio:${id || ''}` });
  const buttons = [...claudePool.enabled.map((s) => button(s.id, t('{id} first', { id: s.id }))), button(null, t('⚖️ By load'))];
  return Array.from({ length: Math.ceil(buttons.length / 3) }, (_, i) => buttons.slice(i * 3, i * 3 + 3));
};
const usageButtons = () => ({ inline_keyboard: [...priorityButtons(), [{ text: t('🔄 Refresh'), callback_data: 'usage' }, { text: t('💬 Chat tokens'), callback_data: 'usage_chat' }], [{ text: t('📅 Week'), callback_data: 'usage_week' }, { text: t('📋 Menu'), callback_data: 'menu' }]] });
const weekButtons = () => ({ inline_keyboard: [[{ text: t('🔄 Refresh'), callback_data: 'usage_week' }, { text: t('📊 Subscription'), callback_data: 'usage' }]] });

// GPT-Live minutes and spend for /usage (HTML-escaped lines, empty when GPT-Live was never configured or used).
function liveUsageHtml() {
  const lines = liveSettings ? liveUsageLines(state.usage, liveSettings) : [];
  if (!lines.length) return '';
  const esc = (line) => line.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
  return [t('🎙 <b>GPT-Live</b>'), ...lines.map((line) => `  ${esc(line)}`)].join('\n');
}

function usageText(ctx) {
  const convId = ctx.convId;
  const today = new Date().toISOString().slice(0, 10);

  const fmtBucket = (b) => {
    if (!b || !b.turns) return t('no data yet');
    const parts = [
      t('turns: <b>{turns}</b>', { turns: b.turns }),
      t('total: <b>{total}</b>', { total: fmtTokens(b.total) }),
      `in: <code>${fmtTokens(b.input)}</code> / out: <code>${fmtTokens(b.output)}</code>`,
    ];
    if (b.thinking) parts.push(`thinking: <code>${fmtTokens(b.thinking)}</code>`);
    if (b.cacheRead) parts.push(`cache: <code>${fmtTokens(b.cacheRead)}</code>`);
    if (b.costUsd > 0) parts.push(`~$${b.costUsd.toFixed(3)}`);
    return parts.join('\n  ');
  };

  const recentDays = Object.keys(state.usage.byDay).sort().slice(-7).reverse();
  const weekLines = recentDays.map((d) => {
    const b = state.usage.byDay[d];
    return t('• <code>{d}</code>: <b>{total}</b> ({turns} turns)', { d, total: fmtTokens(b.total), turns: b.turns });
  });

  return [
    t('📊 <b>Token statistics</b>'),
    '',
    t('💬 <b>Current chat</b> (<code>{id}</code>):', { id: convId ? convId.slice(0, 8) : t('fresh') }),
    `  ${fmtBucket(convId ? state.usage.byConv[convId] : null)}`,
    '',
    t('📅 <b>Today ({today}):</b>', { today }),
    `  ${fmtBucket(state.usage.byDay[today])}`,
    weekLines.length ? t('\n📈 <b>Recent days:</b>\n{list}', { list: weekLines.join('\n') }) : '',
    liveUsageHtml(),
    '',
    t('<i>For subscription quota readings and freshness, open /usage. Chat token totals are not the subscription quota.</i>'),
  ].filter(Boolean).join('\n');
}

async function getDiffSummary(cwd) {
  const git = (args) => safeGit(cwd, args, { timeout: 5000, maxBuffer: 5 * 1024 * 1024 });
  try { await git(['rev-parse', '--is-inside-work-tree']); } catch { return { isRepo: false }; }
  const [branch, unstaged, staged, fullDiff] = await Promise.all([
    git(['status', '-sb']), git(['diff', '--stat']), git(['diff', '--cached', '--stat']),
    git(['diff', 'HEAD']).catch(() => git(['diff'])),
  ]);
  return { isRepo: true, branch: branch.trim(), unstaged: unstaged.trim(), staged: staged.trim(), fullDiff };
}

async function diffPayload(ctx) {
  const cwd = getCtxWorkdir(ctx);
  await restoreWorkdir(getProjectDir(ctx.projectKey), cwd).catch((err) => console.error('Worktree restore:', err.message));
  const label = getProjectLabel(ctx.projectKey);
  const info = await getDiffSummary(cwd);
  if (!info.isRepo) {
    return {
      text: t('📝 <b>Diff · {label}</b>\n\nThe folder <code>{cwd}</code> is not a git repository.', { label: escapeHtml(label), cwd: escapeHtml(cwd) }),
      reply_markup: { inline_keyboard: [[{ text: t('⬅️ Menu'), callback_data: 'menu' }]] },
    };
  }
  const lines = [
    `📝 <b>Git Diff · ${escapeHtml(label)}</b>`,
    '',
    `<pre>${escapeHtml(info.branch.slice(0, 1200))}</pre>`,
  ];
  if (info.staged) lines.push(`<b>Staged:</b>\n<pre>${escapeHtml(info.staged.slice(0, 900))}</pre>`);
  if (info.unstaged) lines.push(`<b>Unstaged:</b>\n<pre>${escapeHtml(info.unstaged.slice(0, 900))}</pre>`);
  if (!info.staged && !info.unstaged) lines.push(t('✨ The working tree is clean.'));

  const buttons = [];
  if (info.fullDiff.trim()) buttons.push({ text: t('📄 Full .diff as a file'), callback_data: 'diff_file' });
  buttons.push({ text: t('🔄 Refresh'), callback_data: 'diff' });

  return {
    text: lines.join('\n'),
    reply_markup: { inline_keyboard: [buttons, [{ text: t('⬅️ Menu'), callback_data: 'menu' }]] },
  };
}

function historyPayload(ctx, page = 0, convOverride = null) {
  const convId = convOverride || ctx.convId;
  const isCustomConv = Boolean(convOverride && convOverride !== ctx.convId && convOverride.length <= 45);
  const label = getProjectLabel(ctx.projectKey);
  if (!convId) {
    return {
      text: t('📖 <b>History · {label}</b>\n\nNo chat started yet - send the first message or pick a past chat in /chats.', { label: escapeHtml(label) }),
      reply_markup: { inline_keyboard: [[{ text: t('📜 Chats'), callback_data: 'chats' }, { text: t('⬅️ Menu'), callback_data: 'menu' }]] },
    };
  }
  const entries = loadTranscript(convId, DATA_DIR, false);
  if (entries.length === 0) {
    return {
      text: t('📖 <b>History · {label}</b> (<code>{id}</code>)\n\nNo messages in the log yet.', { label: escapeHtml(label), id: convId.slice(0, 8) }),
      reply_markup: { inline_keyboard: [[{ text: t('📜 Chats'), callback_data: 'chats' }, { text: t('⬅️ Menu'), callback_data: 'menu' }]] },
    };
  }
  const rendered = renderHistoryPage(entries, page, 6);
  const header = t('📖 <b>History · {label}</b> (<code>{id}</code>)\nShowing {start}–{end} of {total} (page {page}/{totalPages})\n\n', { label: escapeHtml(label), id: convId.slice(0, 8), start: rendered.start, end: rendered.end, total: rendered.total, page: rendered.page + 1, totalPages: rendered.totalPages });
  const cbPrefix = isCustomConv ? `histc:${convId}:` : 'hist:';
  const rows = [
    [
      { text: t('◀️ Earlier · 6'), callback_data: rendered.page + 1 < rendered.totalPages ? `${cbPrefix}${rendered.page + 1}` : 'hist_edge:old' },
      { text: t('Newer · 6 ▶️'), callback_data: rendered.page > 0 ? `${cbPrefix}${rendered.page - 1}` : 'hist_edge:new' },
    ],
    [
      { text: t('📄 Whole chat (.md)'), callback_data: isCustomConv ? `hf:${convId}` : 'histfile' },
      { text: t('📜 Chat list'), callback_data: 'chats' },
    ],
    [{ text: t('⬅️ Menu'), callback_data: 'menu' }],
  ];
  return {
    text: (header + rendered.text).slice(0, 4000),
    reply_markup: { inline_keyboard: rows },
  };
}

function mainMenuPayload(ctx, isForumChat = false) {
  if (ctx.isTopic && orchestra.isLeader(ctx)) return orchestra.menu(ctx);
  const agent = registry.get(ctx.agentId);
  const activeModel = ctx.models[agent.id] || t('default');
  const activeEffort = agent.supportsEffort && ctx.efforts[agent.id] ? ` · ${ctx.efforts[agent.id]}` : '';
  const jk = getJobKey(ctx);
  const curJob = activeJobs.get(jk);
  const topicJobs = getJobsInContext(ctx.chatId, ctx.threadId);
  const qLen = getQueue(jk).length;
  const totalRunning = activeJobs.size;
  let runningText;
  if (topicJobs.length > 1) {
    runningText = t('⚙️ Running in parallel here: {length}', { length: topicJobs.length });
  } else if (curJob) {
    runningText = t('⚙️ Running ({seconds}s)', { seconds: Math.round((Date.now() - curJob.startedAt) / 1000) });
  } else if (topicJobs.length === 1) {
    runningText = t('⚙️ Parallel chat ({seconds}s)', { seconds: Math.round((Date.now() - topicJobs[0].startedAt) / 1000) });
  } else if (totalRunning > 0) {
    runningText = t('🟢 Idle (running in other chats: {totalRunning})', { totalRunning });
  } else {
    runningText = t('🟢 Idle');
  }
  const notifyLabel = state.tmuxNotify !== false ? t('🔔 tmux pushes: ON') : t('🔕 tmux pushes: OFF');
  const selectedDir = getCtxWorkdir(ctx);
  const topicBadge = ctx.isTopic ? (ctx.isTemp ? t(' · <i>temporary topic</i>') : t(' · <i>topic</i>')) : '';

  const text = [
    `🤖 <b>VPS Coding Agents</b>${topicBadge}`,
    '',
    t('🧠 <b>Agent:</b> <code>{name}</code>{note}', { name: escapeHtml(agent.name), note: agent.resolvedBin ? '' : t(' ⚠️ not installed') }),
    t('🎛 <b>Model:</b> <code>{activeModel}{activeEffort}</code>', { activeModel: escapeHtml(activeModel), activeEffort: escapeHtml(activeEffort) }),
    t('📂 <b>Project:</b> <code>{projectKey}</code>', { projectKey: escapeHtml(getProjectLabel(ctx.projectKey)) }),
    t('🌿 <b>Branch:</b> <code>{selectedDir}</code>', { selectedDir: escapeHtml(branchName(selectedDir)) }),
    t('📁 <b>Folder:</b> <code>{selectedDir}</code>', { selectedDir: escapeHtml(selectedDir) }),
    t('💬 <b>Chat:</b> <code>{id}</code>', { id: ctx.convId ? ctx.convId.slice(0, 8) : t('fresh') }),
    t('📊 <b>Status:</b> {runningText}{queue}', { runningText, queue: qLen ? t(' (queued: {qLen})', { qLen }) : '' }),
    '',
    t('Send text, a voice message, a screenshot, <code>/bg task</code> (in parallel here) or <code>!command</code>.'),
  ].join('\n');

  const keyboard = [
    [
      { text: t('📂 Pick a project'), callback_data: 'projects' },
      { text: t('🧠 Agent: {shortName}', { shortName: agent.shortName }), callback_data: 'agents' },
    ],
    [
      { text: t('🎛 Model'), callback_data: 'models' },
      { text: t('🌿 Branch / worktree'), callback_data: 'workspace' },
    ],
    [
      ...(TRUSTED_OWNER ? [{ text: privacy.isPrivate(ctx.projectKey) ? t('🔒 Private contour · this project is private') : t('🔒 Private contour'), callback_data: 'priv:menu' }] : []),
      { text: t('⚙️ Settings'), callback_data: 'settings:menu' },
    ],
    [
      { text: t('📜 Chat list'), callback_data: 'chats' },
      { text: t('📖 Chat history'), callback_data: 'hist:0' },
    ],
    [
      { text: t('🆕 New chat'), callback_data: 'new_chat' },
      { text: '📝 Diff', callback_data: 'diff' },
    ],
    [
      { text: t('📊 Tokens'), callback_data: 'usage' },
      { text: t('➕ Project'), callback_data: 'new_project' },
    ],
  ];

  const waiting = inbox.badge(ctx.chatId);
  keyboard.unshift([{ text: waiting ? t('📍 Now · needs you: {n}', { n: waiting }) : t('📍 Now'), callback_data: 'inbox' }]);
  if (WORKER_MODE && !ADMIN_MODE) keyboard.push([{ text: '🔐 GitHub', callback_data: 'git:check' }]);
  if (TMA_URL && !ctx.isTopic && ctx.chatId === OWNER_ID) keyboard.unshift([{ text: t('✨ Open app'), web_app: { url: TMA_URL } }]);

  if (isForumChat || ctx.isTopic) {
    keyboard.push([
      { text: t('⚡ Temporary topic'), callback_data: 'quick_topic' },
      { text: t('🗂 Sync topics'), callback_data: 'sync_topics' },
    ]);
  }

  if (ctx.isTopic) {
    keyboard.push([
      ctx.closed
        ? { text: t('🔓 Open topic'), callback_data: 'topic_reopen' }
        : { text: t('🔒 Close topic'), callback_data: 'topic_close' },
      { text: t('🗑 Delete topic'), callback_data: 'topic_del_ask' },
    ]);
  }

  keyboard.push([
    { text: notifyLabel, callback_data: 'toggle_notify' },
    { text: t('🖥 VPS ({totalRunning} active)', { totalRunning }), callback_data: 'status' },
  ]);

  if (curJob) {
    const topRow = [{ text: t('⏹ Stop task'), callback_data: `stopj:${curJob.jobId}` }];
    if (isForumChat || ctx.isTopic) {
      topRow.push({ text: t('⚡ Temporary topic'), callback_data: 'quick_topic' });
    }
    keyboard.unshift(topRow);
  } else if (topicJobs.length > 0) {
    keyboard.unshift([{ text: t('⏹ Stop parallel ({length})', { length: topicJobs.length }), callback_data: `stopj:${topicJobs[0].jobId}` }]);
  }

  return { text, reply_markup: { inline_keyboard: keyboard } };
}

const MODELS_PER_PAGE = 5;

function modelsMenuPayload(ctx, reqPage) {
  const agent = registry.get(ctx.agentId);
  const curModel = ctx.models[agent.id] || '';
  const curEffort = ctx.efforts[agent.id] || '';
  const list = agent.listModels ? agent.listModels(agent.resolvedBin) : [];

  const rows = [
    [{ text: t('{mark}Default (from CLI settings)', { mark: !curModel ? '✅ ' : '' }), callback_data: 'setmodel:' }],
  ];

  const preferred = list.length > 12
    ? list.filter((m) => /neon-(high|xhigh|medium)|flash-(high|medium)|opus-5-5-(high|medium)|sonnet-5-5-(high|medium)|gpt-oss/i.test(m.id)).slice(0, 12)
    : list;
  const shown = preferred.length > 0 ? preferred : list.slice(0, 12);

  const curId = agent.id === 'claude' ? aliasTarget(curModel) : curModel;
  const pages = Math.max(1, Math.ceil(shown.length / MODELS_PER_PAGE));
  const curIdx = shown.findIndex((m) => m.id === curId);
  const page = Math.min(pages - 1, Math.max(0, Number.isInteger(reqPage) ? reqPage : (curIdx >= 0 ? Math.floor(curIdx / MODELS_PER_PAGE) : 0)));
  for (const m of shown.slice(page * MODELS_PER_PAGE, (page + 1) * MODELS_PER_PAGE)) {
    rows.push([{ text: `${curId === m.id ? '✅ ' : ''}${m.label}`, callback_data: `setmodel:${m.id}` }]);
  }
  if (pages > 1) {
    rows.push([
      { text: '◀', callback_data: `models:${(page + pages - 1) % pages}` },
      { text: `${page + 1}/${pages}`, callback_data: `models:${page}` },
      { text: '▶', callback_data: `models:${(page + 1) % pages}` },
    ]);
  }

  if (agent.supportsEffort) {
    const levelIds = agent.effortLevels || ['low', 'medium', 'high', 'xhigh'];
    const levels = [
      { id: '', label: 'Auto' },
      ...levelIds.map((id) => ({ id, label: id === 'medium' ? 'med' : id })),
    ];
    rows.push(levels.map((l) => ({
      text: `${curEffort === l.id ? '✅ ' : ''}${l.label}`,
      callback_data: `seteffort:${l.id}`,
    })));
  }

  rows.push([{ text: t('⬅️ Menu'), callback_data: 'menu' }]);

  return {
    text: [
      t('🎛 <b>Model and Effort · {name}</b>', { name: escapeHtml(agent.name) }),
      '',
      t('Model: <code>{model}</code>', { model: escapeHtml(curModel ? (agent.id === 'claude' ? `${prettyModel(aliasTarget(curModel))} · ${aliasTarget(curModel)}` : curModel) : t('default')) }),
      agent.supportsEffort ? `Effort: <code>${escapeHtml(curEffort || t('default'))}</code>` : '',
    ].filter(Boolean).join('\n'),
    reply_markup: { inline_keyboard: rows },
  };
}

function agentsMenuPayload(ctx) {
  const curId = ctx.agentId;
  const rows = registry.list().filter((a) => TRUSTED_OWNER || a.id !== 'vast').map((a) => {
    const installed = Boolean(a.resolvedBin);
    const active = a.id === curId;
    const prefix = active ? '✅ ' : (installed ? '🟢 ' : '⚪ ');
    return [{ text: `${prefix}${a.name}${installed ? '' : t(' (not installed)')}`, callback_data: `agent:${a.id}` }];
  });
  rows.push([{ text: t('🧪 Codex in Claude Code: {state}', { state: state.codexBridgeEnabled ? t('on') : t('off') }), callback_data: 'codex_bridge' }]);
  rows.push([{ text: t('⬅️ Menu'), callback_data: 'menu' }]);
  return {
    text: t('🧠 <b>Choose a CLI agent</b>\n\n🟢 - installed, you can switch right away.\n⚪ - not installed yet (press for the install command).'),
    reply_markup: { inline_keyboard: rows },
  };
}

function codexBridgePayload() {
  const configured = isClaudeConfigured({ ...ENV, HOME });
  return {
    text: t('🧪 <b>Codex inside Claude Code - experimental</b>\n\nStatus: <b>{status}</b>.{note}\n\nWhen enabled, Claude Code can pass requests and project data to Codex. This feature is off for new users and is enabled only after confirmation.', { status: state.codexBridgeEnabled && configured ? t('enabled') : t('disabled'), note: configured ? '' : t('\nSet up Claude Code first.') }),
    reply_markup: { inline_keyboard: [
      [{ text: state.codexBridgeEnabled ? t('Turn off') : t('Show enable confirmation'), callback_data: state.codexBridgeEnabled ? 'codex_bridge_off' : 'codex_bridge_ask' }],
      [{ text: t('⬅️ Agents'), callback_data: 'agents' }],
    ] },
  };
}

function projectsMenuPayload(ctx) {
  const dirs = listProjects();
  const cur = ctx.projectKey;
  const rows = clientMode() ? [] : [
    [{ text: t('{mark}General ({PROJECTS_DIR})', { mark: cur === '_root' ? '✅ ' : '📁 ', PROJECTS_DIR }), callback_data: 'select:_root' }],
  ];
  for (let i = 0; i < dirs.length; i += 2) {
    rows.push(dirs.slice(i, i + 2).map((name) => ({
      text: `${cur === name ? '✅ ' : (privacy.isPrivate(name) ? '🔒 ' : '📂 ')}${name}`,
      callback_data: `select:${name}`,
    })));
  }
  rows.push([
    { text: t('➕ Create project'), callback_data: 'new_project' },
    { text: t('⬅️ Menu'), callback_data: 'menu' },
  ]);
  return {
    text: t('📂 <b>Choose a project</b>{note}\nCurrent: <code>{cur}</code>', { note: ctx.isTopic ? t(' (for this topic)') : '', cur: escapeHtml(getProjectLabel(cur)) }),
    reply_markup: { inline_keyboard: rows },
  };
}

function chatsMenuPayload(ctx) {
  const agent = registry.get(ctx.agentId);
  const sk = `${ctx.projectKey}:${agent.id}`;
  const activeId = ctx.convId;

  const mergedMap = new Map();
  for (const item of (state.history[sk] || [])) {
    mergedMap.set(item.id, { ...item, external: false });
  }
  if (agent.id === 'agy') {
    for (const ext of listExternalAgyChats(getProjectDir(ctx.projectKey), PROJECTS_DIR, 10)) {
      if (!mergedMap.has(ext.id)) {
        mergedMap.set(ext.id, ext);
      } else {
        const curItem = mergedMap.get(ext.id);
        curItem.steps = ext.steps;
        if (ext.updatedAt > (curItem.updatedAt || 0)) curItem.updatedAt = ext.updatedAt;
      }
    }
  }

  const list = [...mergedMap.values()]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 10);

  const rows = [];
  for (const item of list) {
    const icon = item.id === activeId ? '✅ ' : (item.external ? '🖥 ' : '💬 ');
    const stepsTag = item.steps ? ` (${item.steps})` : '';
    const label = `${icon}${sessionName(item).slice(0, 40)}${stepsTag}`;
    rows.push([{ text: label, callback_data: `conv:${item.id}` }]);
  }

  rows.push([
    { text: t('📖 Current history'), callback_data: 'hist:0' },
    { text: t('🆕 New chat'), callback_data: 'new_chat' },
  ]);
  rows.push([{ text: t('⬅️ Menu'), callback_data: 'menu' }]);

  const hint = agent.id === 'agy'
    ? t('💬 - bot chats, 🖥 - chats from your computer/tmux (you can continue them right here):')
    : t('Pick a chat or start a new one:');

  return {
    text: t('📜 <b>Chats</b> <code>{project}</code> · <code>{agent}</code>\n{body}', { project: escapeHtml(getProjectLabel(ctx.projectKey)), agent: escapeHtml(agent.shortName), body: list.length ? hint : t('No chats yet - just send a message.') }),
    reply_markup: { inline_keyboard: rows },
  };
}

// Claude subscriptions in /status: load, sessions pinned to each, reset time of an exhausted one.
function claudeSubscriptionLines(ctx) {
  if (!claudePool.multi) return [];
  const rows = claudePool.snapshot().map((sub) => {
    const state = sub.reserve ? t('reserve: manual only') : sub.disabled ? t('off for new sessions') : sub.exhaustedUntil ? t('limit reached, {reset}', { reset: formatReset(sub.exhaustedUntil, Date.now(), QUOTA_TZ) }) : t('available');
    return t('  • <code>{id}</code>: {active} running, {sessions} sessions · {state}', { id: escapeHtml(sub.id), active: sub.active, sessions: sub.sessions, state: escapeHtml(state) });
  });
  const current = ctx.convId ? claudePool.pinnedTo(ctx.convId) : null;
  return [t('🔑 <b>Claude subscriptions</b>'), ...rows,
    ...(current ? [t('  Current chat is on <code>{id}</code>', { id: escapeHtml(current) })] : [])];
}

// Extra machines in /status: load, sessions, why one takes no work.
async function remoteHostLines() {
  if (!remoteHosts.enabled) return [];
  const rows = (await remoteHosts.snapshot()).map(({ id, sessions, limit, probe, refusal }) => t('  • <code>{id}</code>: {sessions}/{limit} sessions{load} · {state}', {
    id: escapeHtml(id), sessions, limit, state: refusal ? `⚠️ ${escapeHtml(refusal)}` : t('available'),
    load: probe ? t(', load {load}/{cores}, disk {disk}%', { load: probe.load, cores: probe.cores, disk: probe.diskPct }) : '' }));
  return [t('🖥 <b>Extra hosts</b>'), ...rows];
}

// Human size like `free -h` / `df -h`: 3.1Gi, 512Mi.
function humanBytes(n) {
  const units = ['B', 'Ki', 'Mi', 'Gi', 'Ti'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)}${units[i]}`;
}

// Off the event loop: tmux runs as an async child, RAM and disk come from the kernel directly (no fork).
async function statusPayload(ctx) {
  let tmuxOut = t('(none)');
  try { tmuxOut = (await execFileAsync('tmux', ['ls'], { encoding: 'utf8', timeout: 3000 })).stdout.trim() || t('(none)'); } catch {}
  let memOut = '';
  try { const total = os.totalmem(); memOut = `${humanBytes(total - os.freemem())}/${humanBytes(total)}`; } catch {}
  let diskOut = '';
  try {
    const fsStat = fs.statfsSync('/');
    const size = fsStat.blocks * fsStat.bsize, avail = fsStat.bavail * fsStat.bsize, used = size - fsStat.bfree * fsStat.bsize;
    diskOut = `${humanBytes(used)}/${humanBytes(size)} (${Math.ceil((used / (used + avail)) * 100)}%)`;
  } catch {}

  const agentsSummary = registry.list()
    .map((a) => `${a.resolvedBin ? '🟢' : '⚪'} ${a.shortName}`)
    .join('  ');

  const activeLines = [];
  const stopRows = [];
  for (const job of activeJobs.values()) {
    const sec = Math.round((Date.now() - job.startedAt) / 1000);
    const parTag = job.parallelInTopic ? '🔀 ' : '';
    const convShort = job.convId ? ` #${job.convId.slice(0, 4)}` : '';
    const subTag = claudePool.multi && job.subscription ? ` 🔑${job.subscription}` : '';
    const lbl = `${parTag}${getProjectLabel(job.projectKey)} · ${job.agentId}${convShort}${subTag}`;
    activeLines.push(`• <code>${escapeHtml(lbl)}</code> (${sec}s) · 🌿 ${escapeHtml(branchName(job.cwd))}\n  <code>${escapeHtml(job.cwd)}</code> — ${escapeHtml(job.latestAction.slice(0, 40))}`);
    for (const helper of job.subagents?.values() || []) {
      activeLines.push(`  ↳ ${escapeHtml(helper.name)} · ${escapeHtml(helper.model)} · ${escapeHtml(helper.effort)} — ${escapeHtml(helper.action.slice(0, 70))}`);
    }
    stopRows.push([{ text: t('⏹ Stop: {label}', { label: lbl.slice(0, 28) }), callback_data: `stopj:${job.jobId}` }]);
  }
  if (activeJobs.size > 1) {
    stopRows.push([{ text: t('🛑 Stop ALL tasks'), callback_data: 'stopall' }]);
  }

  const text = [
    t('🖥 <b>VPS status</b>'),
    '',
    t('🤖 Agents: {agentsSummary}', { agentsSummary: escapeHtml(agentsSummary) }),
    t('⚙️ Active tasks: <b>{size}</b>', { size: activeJobs.size }),
    ...Object.entries(state.loops).filter(([, loop]) => loop.chatId === ctx.chatId && loop.threadId === ctx.threadId)
      .map(([key, loop]) => t('🔁 Loop {project} · {agent}: {runCount} passes, {state}', { project: escapeHtml(getProjectLabel(loop.projectKey)), agent: escapeHtml(loop.agentId), runCount: loop.runCount, state: activeJobs.has(key) ? t('running') : t('next in {seconds}s', { seconds: Math.max(0, Math.ceil((loop.nextAt - Date.now()) / 1000)) }) })),
    activeLines.length ? activeLines.join('\n') : '',
    ...claudeSubscriptionLines(ctx),
    ...await remoteHostLines(),
    t('⏰ Waiting for events: <b>{length}</b> · /watches', { length: Object.values(state.deploymentWatches).filter((watch) => watch.chatId === ctx.chatId && watch.threadId === ctx.threadId).length }),
    t('🔔 tmux pushes: {state}', { state: state.tmuxNotify !== false ? t('ON') : t('OFF') }),
    memOut ? `🧠 RAM: <code>${escapeHtml(memOut)}</code>` : '',
    diskOut ? t('💾 Disk: <code>{diskOut}</code>', { diskOut: escapeHtml(diskOut) }) : '',
    ...(diskWatched() ? growthLines(readHistory(DISK_HISTORY)).map(escapeHtml) : []),
    '',
    t('🖥 <b>tmux sessions:</b>\n<pre>{tmuxOut}</pre>', { tmuxOut: escapeHtml(tmuxOut) }),
  ].filter(Boolean).join('\n');

  stopRows.push([{ text: t('🔄 Refresh'), callback_data: 'status' }, { text: t('⬅️ Menu'), callback_data: 'menu' }]);
  return { text, reply_markup: { inline_keyboard: stopRows } };
}

async function runQuickShell(ctx, cmd) {
  const cwd = getCtxWorkdir(ctx);
  await restoreWorkdir(getProjectDir(ctx.projectKey), cwd).catch((err) => console.error('Worktree restore:', err.message));
  const label = getProjectLabel(ctx.projectKey);
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawn('bash', ['-lc', cmd], {
      cwd,
      env: agentEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const append = (chunk) => { if (out.length < 200_000) out += chunk.toString('utf8'); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch {} }, 30000);

    child.on('close', async (code) => {
      clearTimeout(timer);
      const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
      const icon = timedOut ? '⏱' : (code === 0 ? '✅' : '❌');
      const header = `${icon} <code>[${escapeHtml(label)}] $ ${escapeHtml(cmd.slice(0, 120))}</code> (${sec}s, exit ${code ?? '?'})`;
      const clean = out.trim();
      if (!clean) {
        await tgSend(ctx.chatId, ctx.threadId, t('{header}\n<i>(empty output)</i>', { header }), { parse_mode: 'HTML' }).catch(() => {});
      } else if (clean.length <= 3400) {
        await tgSend(ctx.chatId, ctx.threadId, `${header}\n<pre>${escapeHtml(clean)}</pre>`, { parse_mode: 'HTML' }).catch(async () => {
          await tgSend(ctx.chatId, ctx.threadId, `${cmd}\n\n${clean.slice(0, 3800)}`);
        });
      } else {
        await tgSend(ctx.chatId, ctx.threadId, t('{header}\n<pre>{tail}</pre>\n<i>Showing the tail; the full output is in the file below.</i>', { header, tail: escapeHtml(clean.slice(-2500)) }), { parse_mode: 'HTML' }).catch(() => {});
        await tgSendDocument(ctx.chatId, ctx.threadId, 'shell-output.txt', clean, `$ ${cmd.slice(0, 200)}`).catch(() => {});
      }
      resolve();
    });
  });
}

async function transcribeAudioViaFallback(audioPath, signal) {
  if (signal?.aborted) return null;
  const transcriber = registry.list().find((a) => a.supportsAudio && a.resolvedBin);
  if (!transcriber) return null;

  const prompt = t('Listen to the audio file {audioPath} with the file-reading tool and output ONLY a verbatim transcript of the user\'s speech, with no explanations or formatting.', { audioPath });
  const args = transcriber.buildArgs({ prompt, convId: null });

  return new Promise((resolve) => {
    const child = spawn(transcriber.resolvedBin, args, {
      cwd: TMP_DIR,
      env: agentEnv({ AGY_BOT_SILENT: '1' }),
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const acc = { convId: null, action: '', streamed: '', finalText: '', durationSec: null, status: null, usage: null };
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        try { transcriber.parseLine(line, acc); } catch {}
      }
    });
    const kill = () => { try { child.kill('SIGKILL'); } catch {} finish(null); };
    const timer = setTimeout(kill, 45000);
    function finish(text) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      resolve(text);
    }
    signal?.addEventListener('abort', kill, { once: true });
    // A failed run is not a transcript: its limit or sign-in message must not become the owner's words.
    child.on('close', (code) => {
      const said = (acc.finalText || acc.streamed).trim();
      finish(code === 0 && acc.status !== 'ERROR' && !cliTextFailure(said) ? said || null : null);
    });
    child.on('error', () => finish(null));
  });
}

async function recognizeTelegramAudio(task, audioPath, { allowed = () => true, signal } = {}) {
  const sttAllowed = Boolean(voiceKeys.get('STT_API_KEY')) && task.voiceSenderId === OWNER_ID;
  const stt = sttAllowed && allowed() ? await transcribeTelegramVoice(audioPath, (req, opts) => {
    if (!allowed()) throw new Error('Voice no longer available');
    return transcribeVoice(req, { ...opts, signal, allowed });
  }) : { text: null, error: null };
  // Why nobody can listen: no key at all, or a key the provider refused. The owner gets the setup screen for both.
  const setup = !voiceKeys.get('STT_API_KEY') ? 'missing' : stt.rejected ? 'rejected' : null;
  const transcript = stt.text || (stt.final || !allowed() ? null : await transcribeAudioViaFallback(audioPath, signal));
  return { transcript, error: stt.error, setup };
}

async function sendVoiceSetupNotice(chatId, threadId, { rejected = false, batch = false } = {}) {
  const privateChat = chatId === OWNER_ID;
  const username = privateChat ? '' : (botProfile ||= await tg('getMe').catch(() => null))?.username;
  const p = voiceSetup.notice({ privateChat, rejected, batch, chatUrl: username ? `https://t.me/${username}?start=voice_setup` : '' });
  await tgSend(chatId, threadId, p.text, { reply_markup: p.reply_markup, link_preview_options: { is_disabled: true } }).catch(() => {});
}

const telegramVoicePreparation = new WeakMap(); // serializable media descriptor -> current preparation
let preparingTelegramVoice = 0;

function cancelTelegramVoice(task) {
  if (task.telegramVoice) telegramVoicePreparation.get(task.telegramVoice)?.controller.abort();
}

async function prepareTelegramVoice(task, { agent = registry.get(task.agentId), eager = false } = {}) {
  const media = task.telegramVoice;
  const permitted = () => !privacy.isPrivateAgent(agent.id) && privacy.check({ project: task.projectKey, agent: agent.id }).ok;
  if (!media || !permitted()) return;
  const saved = media.prepared;
  if (saved?.agentId === agent.id && (saved.transcript || (agent.supportsAudio && saved.audioPath && fs.existsSync(saved.audioPath)))) return saved;
  const previous = telegramVoicePreparation.get(media);
  if (previous?.agentId === agent.id) {
    const result = await previous.promise;
    if (result?.transcript || (agent.supportsAudio && result?.audioPath) || eager || !previous.eager || previous.controller.signal.aborted) return result;
    // Retry a failed speculative attempt when the task actually takes its lane.
    if (telegramVoicePreparation.get(media) === previous) telegramVoicePreparation.delete(media);
    return prepareTelegramVoice(task, { agent });
  }
  if (eager && preparingTelegramVoice >= 2) return;
  previous?.controller.abort();
  const controller = new AbortController();
  const allowed = () => !controller.signal.aborted && permitted();
  preparingTelegramVoice++;
  const promise = (async () => {
    const audioPath = media.audioPath && fs.existsSync(media.audioPath) ? media.audioPath
      : await downloadTelegramFile(media.fileId, media.ext, '', media.voice);
    if (!allowed()) return {};
    // Persist the downloaded file as soon as possible; a restarted gateway may not
    // otherwise have permission to redownload the recording.
    media.audioPath = audioPath;
    saveState(state);
    if (agent.supportsAudio) return { audioPath };
    return { audioPath, ...await recognizeTelegramAudio(task, audioPath, { allowed, signal: controller.signal }) };
  })().then(prepared => {
    if (!allowed()) return {};
    if (prepared.transcript || (agent.supportsAudio && prepared.audioPath)) {
      media.prepared = { agentId: agent.id, ...prepared };
      saveState(state);
    }
    return prepared;
  }).catch(() => ({})).finally(() => { preparingTelegramVoice--; });
  telegramVoicePreparation.set(media, { agentId: agent.id, controller, promise, eager });
  return promise;
}

function telegramAudioPrompt(audioPath, caption) {
  return [
    t('The user sent a voice message from Telegram (audio file: {filePath}).', { filePath: audioPath }),
    t('Be sure to listen to this audio file with the file-reading tool.'),
    t('In the first line of your reply, briefly write in the format "🎤 <gist of what you heard>", then immediately carry out the user\'s request.'),
    caption ? t('Message caption: {caption}', { caption }) : '',
  ].filter(Boolean).join('\n');
}

function rawTelegramAudioPromptMatch(text) {
  if (!text) return null;
  const s = String(text);
  for (const lang of LOCALES) {
    const listenLine = t('Be sure to listen to this audio file with the file-reading tool.', null, { ORBIT_LANG: lang });
    if (!s.includes(listenLine)) continue;
    const headerTpl = t('The user sent a voice message from Telegram (audio file: {filePath}).', { filePath: '\x00' }, { ORBIT_LANG: lang });
    const [prefix, suffix] = headerTpl.split('\x00');
    let audioPath = null;
    const start = s.indexOf(prefix);
    if (start !== -1) {
      const pathStart = start + prefix.length;
      const pathEnd = suffix ? s.indexOf(suffix, pathStart) : s.indexOf('\n', pathStart);
      const found = (pathEnd === -1 ? s.slice(pathStart) : s.slice(pathStart, pathEnd)).trim();
      if (found) audioPath = found;
    }
    return { lang, audioPath };
  }
  return null;
}

function replaceRawTelegramAudioPrompt(text, replacement, audioPath, caption) {
  const match = rawTelegramAudioPromptMatch(text);
  if (!match) return replacement;
  const { lang } = match;
  const targetPath = audioPath || match.audioPath;
  if (targetPath) {
    const fullWithCaption = caption ? [
      t('The user sent a voice message from Telegram (audio file: {filePath}).', { filePath: targetPath }, { ORBIT_LANG: lang }),
      t('Be sure to listen to this audio file with the file-reading tool.', null, { ORBIT_LANG: lang }),
      t('In the first line of your reply, briefly write in the format "🎤 <gist of what you heard>", then immediately carry out the user\'s request.', null, { ORBIT_LANG: lang }),
      t('Message caption: {caption}', { caption }, { ORBIT_LANG: lang }),
    ].join('\n') : null;
    if (fullWithCaption && text.includes(fullWithCaption)) return text.replace(fullWithCaption, replacement);
    const fullBase = [
      t('The user sent a voice message from Telegram (audio file: {filePath}).', { filePath: targetPath }, { ORBIT_LANG: lang }),
      t('Be sure to listen to this audio file with the file-reading tool.', null, { ORBIT_LANG: lang }),
      t('In the first line of your reply, briefly write in the format "🎤 <gist of what you heard>", then immediately carry out the user\'s request.', null, { ORBIT_LANG: lang }),
    ].join('\n');
    if (text.includes(fullBase)) return text.replace(fullBase, replacement);
  }
  return replacement;
}

function quotaRouteAvailable({ agentIdOverride, projectKeyOverride, workdirOverride, explicitConvId, orchestra }) {
  const agent = registry.getExact(agentIdOverride);
  const base = getProjectDir(projectKeyOverride);
  if (!agent?.resolvedBin || (orchestra?.leader && state.orchestra.convId !== explicitConvId)) return false;
  if ((registeredWorktree(base, workdirOverride) || base) !== workdirOverride && !reclaimedInfo(base, projectKeyOverride, workdirOverride)) return false;
  return !(agent.id === 'codex' && agent.claudeFramework &&
    fs.existsSync(path.join(HOME, '.claude', 'projects')) && !hasClaudeSessionFile(explicitConvId));
}

async function enqueueTask(ctx, taskData, immediateSteer = false) {
  const requested = taskData;
  if (await clientProjectGate(ctx, requested)) return { rejected: true, noProject: true };
  try {
    taskData = orchestra.prepare(ctx, taskData);
    if (taskData !== requested && await clientProjectGate(ctx, taskData)) return { rejected: true, noProject: true };
    // A short owner decision ("don't touch it", "decided") becomes a decision record, also for steered messages.
    try { taskData = orchestra.ownerMessage?.(ctx, taskData) ?? taskData; } catch (err) { console.error('Owner decision capture:', err.message); }
    if (requested.quotaContinuation && (
      ['jobKeyOverride', 'projectKeyOverride', 'agentIdOverride', 'workdirOverride', 'explicitConvId']
        .some(key => !requested[key] || requested[key] !== taskData[key]) ||
      !quotaRouteAvailable(taskData))) return { rejected: true };
  }
  catch (err) {
    if (requested.quotaContinuation) return { rejected: true };
    await tgSend(ctx.chatId, ctx.threadId, `⚠️ ${err.message}`);
    return;
  }
  // A private project is worked on only by the private backend. An owner message with a cloud agent selected is
  // routed to Vast; an explicit route to a cloud session (reply to an old message, restored job) is refused.
  if (!taskData.orchestra) {
    const wanted = taskData.agentIdOverride || ctx.agentId;
    const place = taskData.projectKeyOverride || ctx.projectKey;
    if (!privacy.check({ project: place, agent: wanted }).ok) {
      const vastAgent = TRUSTED_OWNER && registry.getExact('vast')?.resolvedBin ? 'vast' : null;
      if (taskData.agentIdOverride || !vastAgent) {
        const notice = sealedNotice(place);
        await tgSend(ctx.chatId, ctx.threadId, notice.text, { parse_mode: 'HTML', reply_markup: notice.reply_markup }).catch(() => {});
        return { rejected: true, sealed: true };
      }
      setCtxAgent(ctx, vastAgent);
      ctx = getCtx(ctx.chatId, ctx.threadId);
      if (taskData.explicitConvId !== undefined) taskData = { ...taskData, explicitConvId: ctx.convId || null };
      await tgSend(ctx.chatId, ctx.threadId, t('🔒 {project} is a private project: this chat now uses Vast, nothing goes to cloud agents.', { project: place })).catch(() => {});
    }
  }
  const jobKey = taskData.jobKeyOverride || getJobKey(ctx);
  const task = {
    id: taskSeq++,
    jobKey,
    chatId: ctx.chatId,
    threadId: ctx.threadId,
    projectKey: taskData.projectKeyOverride || ctx.projectKey,
    agentId: taskData.agentIdOverride || ctx.agentId,
    workdir: taskData.workdirOverride || getCtxWorkdir(ctx),
    ...taskData,
  };
  if (task.telegramVoice && (privacy.isPrivateAgent(task.agentId) || !privacy.check({ project: task.projectKey, agent: task.agentId }).ok)) {
    await tgSend(ctx.chatId, ctx.threadId, t('🔒 Voice is off for private work: speech recognition and synthesis use cloud services. Send the request as text.')).catch(() => {});
    return { rejected: true, sealed: true };
  }
  if (task.explicitConvId === undefined) task.explicitConvId = ctx.convId || null;
  orchestra.approvals.bind(task);
  // The owner answered this session: its earlier question or result no longer waits in the inbox.
  if (!task.quotaContinuation && (!task.orchestra || ownerTurn(task))) inbox.handled({ jobKey, convId: task.explicitConvId });

  if (jobKey === LEADER_KEY && task.agentId === 'claude' && seatable(task)) reseatHeldLeader();

  if (activeJobs.has(jobKey) || startingJobs.has(jobKey) || limitHeld.has(jobKey)) {
    const activeJob = activeJobs.get(jobKey);
    const outcome = immediateSteer && triggerSteer(jobKey, task);
    if (outcome) {
      await tgSend(
        ctx.chatId,
        ctx.threadId,
        outcome === 'injected'
          ? t('💬 Passed the instruction to the active session - background agents keep working.')
          : t('⚡ Interrupting the current step and sending the new instruction to this same chat...'),
        task.replyToMsgId ? { reply_parameters: { message_id: task.replyToMsgId, allow_sending_without_reply: true } } : {}
      );
      return;
    }
    const q = getQueue(jobKey);
    if (limitHeld.has(jobKey) && !limitHeld.get(jobKey).reserveWait) task.waited = true;
    if (ownerTurn(task)) task.queuedAt = Date.now();
    placeVoiceTask(q, task, { onMerge: (t, folded) => console.log(JSON.stringify({ event:'orchestra.owner_merge', task:t.id, merged:folded.length, queue:q.length })) });
    persistJob(jobKey);
    if (task.quotaContinuation) return { queued: true, taskId: task.id };
    if (limitHeld.has(jobKey) && !activeJob && !startingJobs.has(jobKey)) {
      // This queue is paused by the subscription limit: the task is kept and starts after the reset.
      const entry = limitStore(state).entries[jobKey];
      const until = entry?.until || (task.agentId === 'claude' ? claudePool.limitFor({ convId: task.explicitConvId }).until : 0) || quotaHeldUntil(state, task.agentId) || null;
      if (isOwnerLeaderTurn(task)) {
        await orchestra.notifyLimit(ctx, {
          agentId: entry?.agentId || task.agentId,
          limitKind: entry?.limitKind || 'usage',
          until,
          episodeAt: entry?.at ?? null,
          account: limitAccount(entry?.agentId || task.agentId, entry?.sub || claudePool.limitFor({ convId: task.explicitConvId }).subId),
          replyToMsgId: task.userMsgId || task.replyToMsgId || null,
          actor: OWNER_ID,
        });
      } else if (!task.quiet && !task.orchestra) {
        const reset = formatOwnerReset(entry?.until, QUOTA_TZ);
        const heldAgent = entry?.agentId || task.agentId;
        const LIMIT_AGENT = agentTitle(heldAgent);
        // The owner's own message waits behind another agent's pause: offer the free Claude right away.
        const altOk = task.userMsgId && !task.quotaContinuation && heldAgent !== 'claude' && registry.getExact('claude')?.resolvedBin &&
          privacy.check({ project: task.projectKey, agent: 'claude' }).ok && !(claudePool.limitFor({ convId: null }).until > Date.now());
        const urgent = heldAgent === 'claude' ? reserveOffer([{ agentId: 'claude', taskId: task.id, convId: entry?.convId, title: task.displayTitle || task.prompt }]) : null;
        const rows = [...(urgent?.rows || []), ...(altOk ? [[{ text: t('▶️ Run on Claude now'), callback_data: `lq:alt:${task.id}` }]] : [])];
        await tgSend(ctx.chatId, ctx.threadId, [reset
          ? t('⏸ {agent} limit until {reset}: the task is queued and will start by itself after the reset.', { agent: LIMIT_AGENT, reset })
          : t('⏸ The {agent} limit is on: the task is queued and will start by itself after the reset.', { agent: LIMIT_AGENT }), urgent?.line].filter(Boolean).join('\n'),
        {
          ...(task.userMsgId ? { reply_parameters: { message_id: task.userMsgId, allow_sending_without_reply: true } } : {}),
          ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}),
        }).catch(() => null);
      }
      return { queued: true, taskId: task.id, limit: true };
    }
    // One quiet, content-free hint: the live turn is waiting behind running work. Never spoken.
    if (task.orchestra?.voice && !task.orchestra.automatic && !task.orchestra.meeting && !task.orchestra.shortcutId) {
      const target = voiceTarget(task.orchestra);
      if (target) voiceStream.publish({ target, turn:String(task.id), text:'', done:false, waiting:true,
        ...(task.orchestra.requestId ? { requestId:task.orchestra.requestId } : {}) });
    }
    if (drainingForRestart) {
      // Parallel/fork buttons would start new jobs and prolong the restart: just confirm the queue.
      await tgSend(ctx.chatId, ctx.threadId, DRAIN_NOTICE,
        task.userMsgId ? { reply_parameters: { message_id: task.userMsgId, allow_sending_without_reply: true } } : {});
      return;
    }
    const canForkTopic = Boolean(ctx.isTopic || task.isForumChat);
    const canLiveSend = Boolean(activeJob?.canInjectLive?.() && activeJob.activeBgTaskIds?.size > 0 && !task.audioPath && !task.telegramVoice);
    if (task.quiet) return { queued: true, taskId: task.id, canLive: canLiveSend }; // Mini App renders its own queue actions
    const topRow = [{ text: t('🔀 In parallel here'), callback_data: `par:${task.id}` }];
    if (canForkTopic) topRow.push({ text: t('⚡ Temporary topic'), callback_data: `fork:${task.id}` });
    const inline_keyboard = [
      topRow,
      [
        { text: canLiveSend ? t('💬 Send to this chat') : t('⚡ Interrupt now'), callback_data: `steer:${task.id}` },
        { text: t('❌ Discard'), callback_data: `unqueue:${task.id}` },
      ],
    ];
    const promptText = canLiveSend
      ? t('⏳ Agent {state} - message queued (#{length}).\nSend into this same session (background agents will not be interrupted), run in parallel{parallelHint} or wait?', { state: activeJob.waitingForBackground ? t('is waiting for background helpers') : t('is still busy (there are background helpers)'), length: q.length, parallelHint: canForkTopic ? t(', move to a temporary topic') : '' })
      : t('⏳ The agent is still busy - message queued (#{length}).\nRun in parallel right here{topicHint}, interrupt the current step or wait?', { length: q.length, topicHint: canForkTopic ? t(', move to a temporary topic') : '' });
    const sendMenu = tgSend(
      ctx.chatId,
      ctx.threadId,
      task.telegramVoice ? `${t('🎤 Voice received.')} ${t(registry.get(task.agentId).supportsAudio ? 'Preparing the audio…' : 'Transcribing voice message...')}\n\n${promptText}` : promptText,
      {
        ...(task.userMsgId ? { reply_parameters: { message_id: task.userMsgId, allow_sending_without_reply: true } } : {}),
        reply_markup: { inline_keyboard },
      }
    );
    if (task.telegramVoice) void prepareTelegramVoice(task, { eager: true }).then(p => heardOwner(task, p?.transcript));
    await sendMenu;
    return;
  }
  if (drainingForRestart) {
    const q = getQueue(jobKey);
    q.push(task);
    persistJob(jobKey, null);
    if (task.telegramVoice) prepareTelegramVoice(task, { eager: true });
    await tgSend(ctx.chatId, ctx.threadId, DRAIN_NOTICE,
      task.userMsgId ? { reply_parameters: { message_id: task.userMsgId, allow_sending_without_reply: true } } : {}
    ).catch(() => null);
    return { queued: true, taskId: task.id };
  }
  // Fire and forget so other topics/projects/parallel chats can execute concurrently!
  runNextTask(task).catch((err) => console.error('runNextTask error:', err));
  return { queued: false, taskId: task.id };
}

async function runNextTask(task) {
  runningJobs++;
  try {
    await runTaskBody(task);
  } finally {
    dropKeptReply(task); // the turn ended in this process: whatever had to be sent was sent
    if (task.orchestra?.shortcutId) jarvis.complete(task.orchestra.shortcutId,null,false);
    codexMeter.drop(task.id); // a run that ended without its line
    agyMeter.drop(task.id);
    runningJobs--;
    maybeFinishDrain();
  }
}

async function runTaskBody(task) {
  const {
    jobKey,
    chatId,
    threadId,
    displayTitle,
    projectKey,
    agentId,
    imagePath,
    caption,
    parallelInTopic,
    preserveMainConv,
    replyToMsgId,
  } = task;
  if (!orchestra.allows(task)) {
    dropTask(task, task.orchestra.dropReason);
    // The chat of the task has seen "will continue after the restart": say there too that it will not.
    if (!task.orchestra.leader && !task.orchestra.backlogRun) await tgSend(chatId, threadId, t('⏹ The delegated task was cancelled: {reason}.', { reason: orchestra.dropText(task) })).catch(() => null);
    return;
  }
  if (task.orchestra?.shortcutId && !jarvis.waiting(task.orchestra.shortcutId)) return skipUnstartedTask(jobKey);
  if (task.orchestra?.superseded) return skipUnstartedTask(jobKey);
  if (task.orchestra?.ownerApproval && !orchestra.approvals.verify(task)) {
    dropTask(task, 'approval');
    await tgSend(chatId, threadId, t('The approval expired or does not match the task. A new request is needed.'));
    return;
  }
  if (task.quotaContinuation && !quotaRouteAvailable(task)) {
    dropTask(task, 'route');
    await tgSend(chatId, threadId, t('Continuation cancelled: the original dialog, agent or directory is unavailable.'));
    return;
  }
  if (task.orchestra?.leader) task.explicitConvId = orchestra.resumeId(task);
  // One task = one workId for the usage ledger: resumes after a limit or a restart keep it, so the cost adds up.
  if (!task.workId) task.workId = randomUUID().slice(0, 12);
  // A delegated task has only the first words in its title: the whole text decides. Only the type is kept.
  if (!task.workType) task.workType = task.orchestra?.leader ? 'lead' : classifyTask(task.orchestra ? '' : displayTitle || '', projectKey, task.prompt || '');
  const jobId = jobSeq++;
  const starting = { task, jobId, jobKey, chatId, threadId, projectKey, agentId, parallelInTopic, startedAt: Date.now(), latestAction: t('Thinking...') };
  const ownsStart = () => startingJobs.get(jobKey) === starting;
  startingJobs.set(jobKey, starting);
  persistJob(jobKey, task);
  let { prompt, audioPath } = task;
  if (isTopicCtx(threadId) && (!state.contexts[makeCtxKey(chatId, threadId)] || state.contexts[makeCtxKey(chatId, threadId)].closed)) return dropTask(task, 'topic');
  const ctx = getCtx(chatId, threadId);
  const agent = registry.get(agentId);
  // Last line of defence for every path (chat, Mini App, orchestrator, timers, restored jobs): a cloud agent never
  // starts in a sealed private project, and a private run never goes through cloud speech services.
  const sealedVerdict = privacy.check({ project: projectKey, agent: agent.id });
  if (!sealedVerdict.ok) {
    dropTask(task, 'privacy');
    const notice = sealedNotice(projectKey);
    await tgSend(chatId, threadId, notice.text, { parse_mode: 'HTML', reply_markup: notice.reply_markup }).catch(() => {});
    return;
  }
  const privateRun = privacy.isPrivateAgent(agent.id) || privacy.sealed(projectKey);
  if (privateRun && (audioPath || task.telegramVoice || task.orchestra?.voice || rawTelegramAudioPromptMatch(task.prompt))) {
    dropTask(task, 'media');
    await tgSend(chatId, threadId, t('🔒 Voice is off for private work: speech recognition and synthesis use cloud services. Send the request as text.')).catch(() => {});
    return;
  }
  if (task.orchestra?.voiceWorker && (agent.id==='claude' || agent.claudeFramework ||
      /claude|sonnet|haiku|opus|fable/i.test(task.orchestra.model || ctx.models[agent.id] || ''))) {
    dropTask(task, 'agent');
    await tgSend(chatId,threadId,t('The voice task was not started: the selected agent uses Claude. Pick Antigravity.'));
    return;
  }
  // Queued and restored tasks must not inherit getProjectDir's root fallback.
  if (clientNeedsProject(projectKey)) return dropTask(task, 'route');
  const base = clientMode() ? path.join(PROJECTS_DIR, projectKey) : getProjectDir(projectKey);
  let cwd;
  try { placeCodexTask(task, agent, base, ctx); cwd = await taskWorkspace(task, base, starting, ownsStart); }
  catch (err) {
    if (!ownsStart()) return;
    skipUnstartedTask(jobKey);
    const text = t('The task was not started, its working copy is unavailable: {reason}', { reason: err.message });
    await tgSend(chatId, threadId, `⚠️ ${text}`).catch(() => {});
    if (task.orchestra && !task.orchestra.superseded) {
      await orchestra.finish(task, task.explicitConvId || null, text, false).catch(error => console.error('Orchestra completion:', error.message));
    }
    return;
  }
  if (!cwd) return; // stopped while waiting, or the bot restarts and resumes the saved task
  if (clientMode() && cwd === fs.realpathSync(PROJECTS_DIR)) return dropTask(task, 'route');
  starting.cwd = cwd;
  let worktreeInfo = '';
  if (cwd !== base) {
    try { worktreeInfo = worktreeBrief(await prepareWorktree(base, cwd)); } catch (err) { console.error('Worktree preparation:', err.message); }
    if (!ownsStart()) return;
  }
  const launchBranch = branchName(cwd);
  const label = getProjectLabel(projectKey);
  const baseTag = `${label} · ${agent.shortName}`;

  if (agent.id === 'vast') {
    const active = TRUSTED_OWNER ? await vastService.activeUnit() : null;
    const snapshot = active ? await vastService.status().catch(() => null) : null;
    if (!ownsStart()) return;
    if (!orchestra.allows(task)) return dropTask(task);
    if (state.vastSession?.phase !== 'ready' || state.vastSession.preset !== active ||
        !snapshot?.ready || snapshot.failed || snapshot.exhausted) {
      await tgSend(chatId, threadId, vastDownNotice({ unit: active, session: state.vastSession }), TRUSTED_OWNER && !active ? {
        reply_markup: { inline_keyboard: [VALID_PRESETS.map(preset => ({ text: t('▶️ Start {preset}', { preset }), callback_data: `priv:vs:${preset}` }))] },
      } : {});
      if (ownsStart()) skipUnstartedTask(jobKey);
      // The orchestrator must get a result, not silence: report the failure as the task outcome.
      if (task.orchestra && !task.orchestra.superseded) {
        await orchestra.finish(task, task.explicitConvId || null, t('Vast is not running: the task was not started. Start a Vast session and delegate again.'), false)
          .catch(error => console.error('Orchestra completion:', error.message));
      }
      return;
    }
    touchVast();
  }

  if (!agent.resolvedBin) {
    await tgSend(
      chatId,
      threadId,
      t('⚠️ Agent <b>{name}</b> is not installed on the VPS.\n\nInstall:\n<pre>{installHint}</pre>\nOr switch the agent in /agent.', { name: escapeHtml(agent.name), installHint: escapeHtml(agent.installHint) }),
      {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: t('🧠 Pick an agent'), callback_data: 'agents' }]] },
      }
    );
    if (ownsStart()) dropTask(task, 'agent');
    return;
  }

  // Parallel same-folder worktree safety guard
  const ownsCwd = ctx.isTopic && ctx.raw.ownedWorktrees?.some((item) => item.dir === cwd);
  const ownBranch = codexSandboxed(agent) && !task.orchestra?.leader ? commitTarget(base, cwd) : null;

  const sibling = findOtherJobInSameCwd(jobKey, cwd);
  const siblingWarn = sibling
    ? t('\n⚠️ A parallel task is already running in folder {label} - the agent was warned about git worktree.', { label })
    : '';


  let convId = task.explicitConvId !== undefined ? task.explicitConvId : (ctx.convId || null);
  if (!task.quotaContinuation && agent.id === 'codex' && agent.claudeFramework && convId &&
      fs.existsSync(path.join(HOME, '.claude', 'projects')) && !hasClaudeSessionFile(convId, cwd)) {
    prompt = freshThreadPrompt(prompt, loadTranscript(convId, DATA_DIR).slice(-4));
    convId = null;
  }
  // A thread id without a rollout on disk cannot be resumed: start a new thread instead of failing on every launch.
  if (convId && agent.id === 'codex' && !agent.claudeFramework &&
      codexRolloutExists(ENV.CODEX_HOME || path.join(HOME, '.codex'), convId) === false) {
    // A session started through Claude Code cannot be resumed by the Codex CLI. Its first message starts a new thread and
    // says so; later messages to the old id go on in that thread.
    const next = state.codexMoved?.[convId];
    if (next && codexRolloutExists(ENV.CODEX_HOME || path.join(HOME, '.codex'), next)) convId = task.explicitConvId = next;
    else {
      console.log(JSON.stringify({ event: 'resume.stale', agent: agent.id, convId, where: 'preflight' }));
      prompt = freshThreadPrompt(prompt, loadTranscript(convId, DATA_DIR).slice(-4));
      if (hasClaudeSessionFile(convId)) {
        task.movedToCodex = convId;
        await tgSend(chatId, threadId, t('\u2139\ufe0f Codex now runs directly, so the session started through Claude Code cannot be continued. This task goes on in a new session that gets the last messages of the old one.')).catch(() => null);
      }
      convId = null;
    }
  }
  // A session that was already continued elsewhere keeps going there, not from the old dialog once more.
  if (agent.id === 'claude' && convId && !task.reserve && !task.quotaContinuation && limitStore(state).entries[jobKey]?.status !== 'waiting') {
    const successor = claudePool.movedTo(convId);
    if (successor) { convId = successor; task.explicitConvId = successor; }
  }
  if (convId && agent.claudeFramework) {
    await unpackJournal(convId);
    if (!ownsStart()) return;
  }
  let reserveWaits = false;
  // The reserve account runs only what the owner sent there with the button. Every other turn leaves a session that sits on it.
  if (agent.id === 'claude') {
    // A run is on the reserve for one of three reasons, all the owner's: the button under it, his manual switch, or his
    // permission for the night shift until a given time.
    const spare = claudePool.reserveId();
    if (!task.button || task.reserve !== spare || claudePool.exhaustedUntil(spare)) { delete task.reserve; delete task.button; }
    delete task.byGrant;
    if (!task.reserve && spare && !hasCcSwitchRoute() && !claudePool.exhaustedUntil(spare)) {
      if (manualAllows(task, convId)) task.reserve = spare;
      else if (grantAllows(task, convId)) { task.reserve = spare; task.byGrant = true; }
    } else if (spare && claudePool.exhaustedUntil(spare)) noteReserveSpent();
    reserveWaits = waitsForReserve(task, convId);
    if (reserveWaits) task.reserveWait = true; else delete task.reserveWait;
    const move = Boolean(convId) && !reserveWaits && (task.reserve ? claudePool.pinnedTo(convId) !== task.reserve : claudePool.reservedFor(convId));
    if (move) {
      const tail = seatable(task) ? [] : loadTranscript(convId, DATA_DIR).slice(-4);
      // The leader gets its recent dialog from context(); a move back also forgets the reserve session.
      if (seatable(task)) leaderAccount.seat(task.reserve || claudePool.freeSub() || claudePool.limitFor({}).subId);
      const title = sessionMoveTitle(task);
      const next = reseatTask(task);
      Object.assign(task, next, { prompt: tail.length ? freshThreadPrompt(next.prompt, tail) : next.prompt, resumeAfterRestart: false });
      ({ prompt } = task);
      if (!task.reserve && !seatable(task)) {
        task.movedFrom = convId;
        if (!task.orchestra?.backlogRun) await announceSessionMove(task, title, claudePool.reserveId(), tail.length, true);
      }
      convId = null;
    }
  }
  // A disabled account (CLAUDE_SUB_DISABLED) runs nothing, also for sessions that started on it.
  if (agent.id === 'claude' && convId && claudePool.disabledFor(convId)) {
    const from = claudePool.limitFor({ convId }).subId;
    const waited = limitStore(state).entries[jobKey]?.status === 'waiting' || task.quotaContinuation;
    if (seatable(task)) {
      const to = claudePool.freeSub() || claudePool.limitFor({}).subId;
      if (leaderAccount.seat(to)) {
        Object.assign(task, reseatTask(task));
        ({ prompt } = task);
        announceLeaderMove(from, to);
      }
    } else if (waited) return dropDisabledWork(task, from);
    else {
      const tail = loadTranscript(convId, DATA_DIR).slice(-4);
      const title = sessionMoveTitle(task);
      Object.assign(task, { prompt: freshThreadPrompt(task.prompt, tail), explicitConvId: null, resumeAfterRestart: false, movedFrom: convId });
      ({ prompt } = task);
      await announceSessionMove(task, title, from, tail.length);
    }
    convId = null;
  }
  // The leader's account is at its limit and another one is free: a new leader session there instead of a queue.
  if (agent.id === 'claude' && !task.reserve && seatable(task) && convId) {
    const lim = claudePool.limitFor({ convId });
    const to = lim.until > Date.now() ? claudePool.freeSub(lim.subId) : null;
    if (to && leaderAccount.seat(to)) {
      Object.assign(task, reseatTask(task));
      ({ prompt } = task);
      convId = null;
      announceLeaderMove(lim.subId, to);
    }
  }
  if (task.orchestra?.leader) task.orchestra.seat = state.orchestra.seat || 0;
  if (agent.id === 'claude' && claudePool.manual().tasks) usageLogins.refresh(); // the margin is judged by these readings
  // A loop pass is not queued for a limit: with only the margin left it is put off to the reset.
  const passMargin = agent.id === 'claude' && task.loopRun && !task.reserve ? (reserveWaits ? reserveSpentUntil() : marginFor(task, convId)?.until) : 0;
  if (passMargin && state.loops[jobKey]) {
    Object.assign(state.loops[jobKey], { nextAt: passMargin, floorWait: true });
    startingJobs.delete(jobKey);
    const next = getQueue(jobKey).shift();
    persistJob(jobKey, next || null);
    if (next) await runNextTask(next); else scheduleLoop(jobKey);
    return;
  }
  // The subscription is known to be limited: the task waits for the reset in its own queue instead of failing.
  if (LIMIT_ON && agent.id === 'claude' && limitParkable(task) && !task.reserve) {
    let lim = claudePool.limitFor({ convId }), source = 'event';
    const margin = marginFor(task, convId);
    if (reserveWaits) { lim = { subId: claudePool.reserveId(), until: reserveSpentUntil() }; source = 'reserve'; }
    else if (margin?.until > Math.max(lim.until, Date.now())) { lim = { subId: margin.sub, until: margin.until }; source = 'floor'; }
    if (lim.until > Date.now()) {
      holdForLimit(task, { convId, until: lim.until, limitKind: 'usage', source, sub: lim.subId, kind: task.quotaContinuation ? 'resume' : 'task', label });
      if (task.orchestra?.leader && !task.resumeAfterRestart) {
        const waitingOwner = isOwnerLeaderTurn(task) ? task : getQueue(jobKey).find(isOwnerLeaderTurn);
        if (waitingOwner) {
          const entry = limitStore(state).entries[jobKey];
          await orchestra.notifyLimit(ctx, {
            agentId: agent.id,
            limitKind: entry?.limitKind || 'usage',
            until: lim.until,
            episodeAt: entry?.at ?? null,
            account: limitAccount(agent.id, lim.subId),
            replyToMsgId: waitingOwner.userMsgId || waitingOwner.replyToMsgId || null,
            actor: OWNER_ID,
          });
        }
      } else if (!task.quiet && !task.orchestra && !task.resumeAfterRestart) {
        const reset = formatOwnerReset(lim.until, QUOTA_TZ);
        const LIMIT_AGENT = agentTitle(agent.id);
        const urgent = reserveOffer([limitStore(state).entries[jobKey]]);
        await tgSend(chatId, threadId, [source === 'reserve'
          ? t('\u23f8 The reserve account is at its limit: the task is queued and will start there by itself after the reset.')
          : source === 'floor'
          ? t('⏸ The ordinary Claude account has {pct}% or less left; that is kept for the orchestrator. The task is queued and will start by itself after the reset.', { pct: FLOOR_PCT })
          : reset
          ? t('⏸ {agent} limit until {reset}: the task is queued and will start by itself after the reset.', { agent: LIMIT_AGENT, reset })
          : t('⏸ The {agent} limit is on: the task is queued and will start by itself after the reset.', { agent: LIMIT_AGENT }), urgent?.line].filter(Boolean).join('\n'),
          { ...(replyToMsgId ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {}),
            ...(urgent?.rows.length ? { reply_markup: { inline_keyboard: urgent.rows } } : {}) }).catch(() => null);
      }
      return;
    }
  }
  const formatTag = (cid) => {
    if (!parallelInTopic) return baseTag;
    const short = cid ? ` · #${cid.slice(0, 4)}` : '';
    return `🔀 ${baseTag}${short}`;
  };

  let statusMsgId = null;
  let statusClosed = false;
  let placement = null; // set when the session runs on another host
  function closeStatus() {
    if (statusClosed) return;
    statusClosed = true;
    if (statusMsgId) return tg('deleteMessage', { chat_id: chatId, message_id: statusMsgId }).catch(() => {});
  }
  starting.closeStatus = closeStatus;
  const { model: statusModel, effort: statusEffort } = orchestra.launch(task, agent, ctx, convId);
  const statusTitleText = statusTitle({ topicTitle: ctx.isTopic ? ctx.raw?.title : '', displayTitle, prompt: task.prompt });
  const siblingNote = sibling ? t('⚠️ A parallel task is already running in this folder.') : '';
  const statusBase = (elapsedSec, accNow = null) => ({
    title: statusTitleText, project: placement ? `${label} · 🖥 ${placement.host}` : task.reserve ? `${label} · ${t('🚨 reserve {account}', { account: task.reserve })}` : label, agentName: agent.shortName,
    model: resolveModel({ agent, model: statusModel, acc: accNow }), effort: resolveEffort({ agent, effort: statusEffort }),
    elapsedSec, branch: launchBranch, parallelTag: parallelInTopic ? `🔀${(accNow?.convId ?? convId) ? ` #${(accNow?.convId ?? convId).slice(0, 4)}` : ''}` : '',
  });
  const quietAutonomy = Boolean(task.orchestra?.heartbeat || task.orchestra?.backlogRun);
  // A quiet event of the orchestrator (content marks): whatever it answers stays out of the chat.
  const unspoken = quietAutonomy || Boolean(task.orchestra?.silent);
  const quietCheck = unspoken || task.orchestra?.shortcutId || task.orchestra?.deliveryId || task.orchestra?.workerNotice;
  if (!quietCheck && !task.orchestra?.voice) {
    const needsStt = !agent.supportsAudio && Boolean(audioPath || task.telegramVoice || rawTelegramAudioPromptMatch(task.prompt));
    const sendStatus = tgSend(
      chatId,
      threadId,
      renderStatus({ ...statusBase(0), action: needsStt ? t('Transcribing voice message...') : t('Thinking...'), note: siblingNote }),
      {
        parse_mode: 'HTML',
        ...(replyToMsgId ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {}),
        reply_markup: { inline_keyboard: [[{ text: t('⏹ Stop'), callback_data: `stopj:${jobId}` }]] },
      }
    ).then((sent) => {
      if (!sent?.message_id) return;
      const current = activeJobs.get(jobKey);
      if (statusClosed || (!ownsStart() && current?.task !== task)) {
        return tg('deleteMessage', { chat_id: chatId, message_id: sent.message_id }).catch(() => {});
      }
      statusMsgId = sent.message_id;
      starting.statusMsgId = statusMsgId;
      starting.convId = convId;
      if (current?.task === task) current.statusMsgId = statusMsgId;
      recordMsgRoutes(chatId, [statusMsgId], current?.convId || convId, projectKey, agent.id, cwd, jobKey);
      if (state.jobs[jobKey]?.active?.id === task.id) {
        state.jobs[jobKey].statusMsgId = statusMsgId;
        saveState(state);
      }
      if (task.previousStatusMsgId) {
        tg('deleteMessage', { chat_id: chatId, message_id: task.previousStatusMsgId }).catch(() => {});
      }
    }).catch(() => {});
    if (!task.fastSteer && !task.telegramVoice) await sendStatus;
  }
  if (!ownsStart()) return;

  let transcriptPrefix = '';
  const voiceTask = Boolean(audioPath || task.telegramVoice || task.hasVoice);
  if (task.telegramVoice) {
    const prepared = await prepareTelegramVoice(task, { agent });
    if (!ownsStart()) { closeStatus(); return; }
    if (!privacy.check({ project: projectKey, agent: agent.id }).ok) {
      closeStatus();
      dropTask(task, 'privacy');
      const notice = sealedNotice(projectKey);
      await tgSend(chatId, threadId, notice.text, { parse_mode: 'HTML', reply_markup: notice.reply_markup }).catch(() => {});
      return;
    }
    if (!prepared?.audioPath || (!agent.supportsAudio && !prepared.transcript)) {
      closeStatus();
      dropTask(task, 'media');
      if (prepared?.audioPath && prepared.setup) return sendVoiceSetupNotice(chatId, threadId, { rejected: prepared.setup === 'rejected' });
      await tgSend(chatId, threadId, !prepared?.audioPath ? t('❌ Could not process the voice message.') :
        t('⚠️ {name} cannot read audio directly, and the voice message could not be transcribed.{reason}', { name: agent.name, reason: prepared.error ? ` ${prepared.error}` : '' }));
      return;
    }
    if (prepared.transcript) {
      transcriptPrefix = voiceTranscriptPrefix(prepared.transcript);
      task.prompt = caption ? t('{transcript}\n\nAddition: {caption}', { transcript: prepared.transcript, caption }) : prepared.transcript;
      delete task.audioPath;
      audioPath = null;
    } else {
      audioPath = task.audioPath = prepared.audioPath;
      task.prompt = telegramAudioPrompt(audioPath, caption);
    }
    task.hasVoice = true;
    heardOwner(task, prepared.transcript);
    saveState(state);
    prompt = task.prompt;
  } else if (!agent.supportsAudio && (audioPath || rawTelegramAudioPromptMatch(task.prompt))) {
    // Existing audio jobs (including resumed after restart or switched from an audio-capable agent):
    // an agent without audio support must never receive a raw audio file prompt.
    const rawMatch = rawTelegramAudioPromptMatch(task.prompt);
    const sourceAudio = audioPath || rawMatch?.audioPath || null;
    const permitted = () => !privacy.isPrivateAgent(agent.id) && privacy.check({ project: projectKey, agent: agent.id }).ok;
    const { transcript, error, setup } = sourceAudio && fs.existsSync(sourceAudio)
      ? await recognizeTelegramAudio(task, sourceAudio, { allowed: permitted })
      : { transcript: null, error: null };
    if (!ownsStart()) { closeStatus(); return; }
    if (!permitted()) {
      closeStatus();
      dropTask(task, 'privacy');
      const notice = sealedNotice(projectKey);
      await tgSend(chatId, threadId, notice.text, { parse_mode: 'HTML', reply_markup: notice.reply_markup }).catch(() => {});
      return;
    }
    if (!transcript) {
      closeStatus();
      dropTask(task, 'media');
      if (setup) return sendVoiceSetupNotice(chatId, threadId, { rejected: setup === 'rejected' });
      await tgSend(chatId, threadId, t('⚠️ {name} cannot read audio directly, and the voice message could not be transcribed.{reason}', { name: agent.name, reason: error ? ` ${error}` : '' }));
      return;
    }
    transcriptPrefix = voiceTranscriptPrefix(transcript);
    const spokenPrompt = caption ? t('{transcript}\n\nAddition: {caption}', { transcript, caption }) : transcript;
    task.prompt = replaceRawTelegramAudioPrompt(task.prompt, spokenPrompt, sourceAudio, caption);
    delete task.audioPath;
    audioPath = null;
    task.hasVoice = true;
    saveState(state);
    prompt = task.prompt;
  }

  if (ownsCwd) {
    prompt = t('[SYSTEM NOTE: The current folder {cwd} is already a separate git worktree of this topic. Work in it; do not create a second copy unless the user asks directly.]\n\n{prompt}', { cwd, prompt });
  }
  if (sibling) {
    prompt = t('[SYSTEM NOTE: Another agent session is working in folder {cwd} in parallel right now. Do not overwrite someone else\'s uncommitted edits; if the task requires code changes, work in a separate git worktree.]\n\n{prompt}', { cwd, prompt });
  }

  if (task.resumeAfterRestart && convId) {
    prompt = t('The service was restarted while you were working. Resume the unfinished task in this session: first check the state of the files and the history, and do not repeat actions that are already done. Original request: {prompt}', { prompt: task.prompt });
  }
  const usesClaudeFramework = Boolean(agent.claudeFramework);
  const meta = task.orchestra;
  let leaderSystem = '';
  const warmCall = agent.id === 'agy' && meta?.voice && meta.callId && !meta.meeting &&
    (!meta.automatic || (meta.leader && meta.shortcutId && jarvis.waiting(meta.shortcutId))) &&
    !meta.from && !meta.ownerApproval && !task.resumeAfterRestart &&
    !drainingForRestart && ENV.AGY_WARM_VOICE !== '0' ? meta.callId : null;
  const turnNonce = warmCall ? randomBytes(16).toString('hex') : '';
  try {
    const fallback = usesClaudeFramework && (agent.id !== 'vast' || ENV.VAST_BRIDGE !== '0') ? null : `node ${JSON.stringify(path.join(BOT_DIR, 'scripts', 'orchestra-call.mjs'))}${turnNonce ? ' '+turnNonce : ''}`;
    if (meta?.leader && coreMetrics && !meta.voice) await coreMetrics.refresh();
    // Claude-framework leader: the standing rules go once into the system prompt (cached, not repeated in the history).
    leaderSystem = meta?.leader && usesClaudeFramework ? orchestra.stableContext?.() || '' : '';
    prompt = `${orchestra.context(task, prompt, fallback, convId, { system: Boolean(leaderSystem) })}\n\n${prompt}`;
    if (fallback && !meta?.shortcutId) prompt = `${t('To attach a file to this Telegram topic, pass JSON {"action":"send_files","files":[{"path":"/absolute/path"}]} on stdin to {command}. Only files with returned Telegram message IDs were confirmed.', { command: fallback })}\n\n${prompt}`;
    if (fallback && ownBranch) prompt = `${t('Commit every 20-30 minutes and at the end: pass JSON {"action":"commit","message":"what changed","files":["path/to/file"]} on stdin to {command}. The bot checks for secrets and commits these files to your branch {branch}, locally; git add and git commit do not work in your sandbox.', { command: fallback, branch: ownBranch.branch })}\n\n${prompt}`;
    else if (fallback && codexSandboxed(agent) && !meta?.leader && fs.realpathSync(cwd) === sharedCheckout(base)) prompt = `${t('This session works in the shared project folder, where commits are not available to you: do not edit files here. If changes are needed, say that the task must be started as a new session; it gets its own working copy and branch.')}\n\n${prompt}`;
    if (projectKey !== '_root' && base !== PROJECTS_DIR && listProjects().includes(projectKey)) {
      const hidden = new Set(privacy.list().filter(({ project }) => !privacy.visibleTo({ viewerAgent: agent.id, project })).map(({ project }) => project.toLowerCase()));
      prompt = appendDelegationProjectContext(prompt, { projectDir: base,
        isRepoVisible: repo => !hidden.has(repo.split('/').at(-1).toLowerCase()) });
    }
  } catch (error) {
    dropTask(task, 'memory');
    await tgSend(chatId, threadId, t('Memory read error: {message}', { message: error.message }));
    return;
  }
  // The Vast agent gets the same bridge (orchestra_*, ask_agent, generate_image, send_files, youtube_*) as the Claude orchestrator; VAST_BRIDGE=0 returns the old CLI-only mode.
  const usesClaudeBridge = usesClaudeFramework && (agent.id !== 'vast' || ENV.VAST_BRIDGE !== '0');
  const agentHelp = text => t('You can delegate independent parts of the task to the built-in Agent, choosing the model and effort for the helper when justified. Track their results before answering; use SendMessage to coordinate with running agents. If you need to continue after a deploy, use the watch_deployment tool: the bot will resume this session after the event completes.\n\n{prompt}', { prompt: text });
  if (usesClaudeBridge && leaderSystem) leaderSystem = `${leaderSystem}\n${agentHelp('').trim()}`;
  else if (usesClaudeBridge && !meta?.shortcutId) prompt = agentHelp(prompt);
  const { model, effort } = orchestra.launch(task, agent, ctx, convId);
  const noWebSearch = agent.id === 'vast' || (agent.id === 'claude' && !ENV.CODEX_CLAUDE_PROXY_URL && hasCcSwitchRoute());
  // Agents must not spawn their own worktrees: Claude's native EnterWorktree is disabled and `git worktree add`
  // outside the managed directory is rejected by a PreToolUse hook (see scripts/worktree-guard.mjs).
  const disallowedTools = [...(noWebSearch ? ['WebSearch'] : []), ...(usesClaudeFramework ? ['EnterWorktree'] : [])];
  const guardHooks = [{ matcher: 'Bash', hooks: [{ type: 'command',
    command: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(BOT_DIR, 'scripts', 'worktree-guard.mjs'))}` }] }];
  // Cloud agents also pass every tool call through the private-folder guard (the folder list is read at call time).
  if (!privacy.isPrivateAgent(agent.id)) guardHooks.push({ matcher: '.*', hooks: [{ type: 'command',
    command: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(BOT_DIR, 'scripts', 'private-guard.mjs'))}` }] });
  // Opt-in (VAST_JAIL=1): the Vast agent also gets the strict jail (fails closed). Off by default.
  if (agent.id === 'vast' && ENV.VAST_JAIL === '1') guardHooks.push({ matcher: '.*', hooks: [{ type: 'command',
    // Claude Code blocks a call only on exit code 2: a guard that cannot start (exit 1, 127) must block too.
    command: `${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(BOT_DIR, 'scripts', 'vast-jail.mjs'))} || exit 2` }] });
  // Incoming Telegram files live in TMP_DIR, outside the working folder: without the rule a non-bypass run cannot open them.
  const guardSettings = usesClaudeFramework ? { hooks: { PreToolUse: guardHooks }, permissions: { allow: readAllowRules(TMP_DIR) } } : null;
  if (guardSettings && agent.id === 'vast') guardSettings.env = vastSettingsEnv(VAST_ENDPOINT);
  const workspaceRules = `${worktreeRules(worktreeInfo)}\n${checkRules()}`;
  if (!usesClaudeFramework && !convId) prompt = `${workspaceRules}\n\n${prompt}`;
  if (!privateRun && privacy.sealedDirs(PROJECTS_DIR, worktreesRoot()).length) {
    prompt = `${t('[PRIVACY NOTE: some folders next to this project are private. Do not open, list, search or copy any project folder other than the current one.]')}\n\n${prompt}`;
  }
  const voiceNote = privateRun || task.orchestra?.automatic ? '' : voiceHelpNote(task.prompt, voiceKeys.status());
  if (voiceNote) prompt = `${voiceNote}\n\n${prompt}`;
  // The last words of an automatic turn: a long report above them otherwise sets the form of the answer. A turn of the
  // owner keeps their words last.
  const askedLimit = replyLimit(task);
  if (askedLimit === SHORT_LIMITS.report) prompt = `${prompt}\n\n${t('[Reply like a person in a chat: up to {limit} characters, plain sentences, no headings, bold or lists. Do not retell the report.]', { limit: askedLimit })}`;
  const useLiveStdin = Boolean(agent.supportsLiveStdin);
  const timing = meta?.voice && !meta.shortcutId ? voiceTiming(task, entry => console.log(JSON.stringify(entry))) : null;
  const spoken = meta?.shortcutId ? null : voiceTurn(task, event => {
    timing?.(event);
    if (!meta.superseded && orchestra.enabled() && state.orchestra.generation === meta.generation) voiceStream.publish(event);
  });
  // A session that needs nothing of this machine but its worktree may run on another host (docs/specs/multi-host.md).
  const remoteNotices = [];
  // Delegated and shift heavy tasks take a slot: on a host, or one of this server's own.
  const counted = Boolean(meta?.heavy);
  heavySlots.release(jobKey);
  const movable = remoteHosts.enabled && isLinkedWorktreeDir(cwd);
  const settled = await waitForHeavySlot(task, starting, ownsStart, async () => {
    let wait = false;
    if (movable) {
      const local = meta?.leader || meta?.voice || meta?.shortcutId || meta?.ownerApproval || meta?.scope || privateRun || quietAutonomy ||
        imagePath || audioPath || prompt.includes(TMP_DIR) || hasCcSwitchRoute();
      const placed = await remoteHosts.place({ cwd, repo: base, project: projectKey, convId, busyHere: Boolean(findOtherJobInSameCwd(jobKey, cwd)),
        eligible: agent.id === 'claude' && !local, heavy: counted || looksHeavy(task.prompt), text: task.prompt, counted, reserve: task.reserve || null,
        // The work of a night shift goes to the hosts first, in the order of the registry; so does anything that finds this server full.
        inOrder: Boolean(meta?.shift), localFull: counted && (!heavySlots.hasRoom() || !heavyDiskOk()),
        accountFor: only => claudePool.accountFor({ convId, only: task.orchestra?.leader ? only : only.filter(id => !keptUntil(id)) }) })
        .catch(error => { console.error('Remote hosts:', error.message); return { placement: null, notices: [] }; });
      placement = placed.placement;
      wait = Boolean(placed.wait);
      for (const notice of placed.notices) if (!remoteNotices.some(x => JSON.stringify(x) === JSON.stringify(notice))) remoteNotices.push(notice);
    }
    return Boolean(placement) || !counted || (!wait && claimHeavy(jobKey));
  });
  if (!settled || !ownsStart()) { // stopped or restarting while it waited or the host answered
    placement?.release();
    if (ownsStart()) startingJobs.delete(jobKey); // state.jobs keeps the task
    closeStatus();
    return;
  }
  // Only when the owner talks to this session: background, delegated and voice turns have nobody to press a button.
  const asks = useLiveStdin && !quietCheck && !state.loops[jobKey] && (!meta || isOwnerLeaderTurn(task)) ? promptDesk.session({
    chatId, threadId, replyTo: replyToMsgId, label, title: displayTitle, jobKey, projectKey, agentId: agent.id,
    write(message) {
      if (jobObj.stdinClosed || !child.stdin?.writable) throw new Error('stdin is closed');
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    onCard: (id) => recordMsgRoutes(chatId, [id], acc.convId, projectKey, agent.id, cwd, jobKey),
    onChange: (open) => { acc.action = open ? t('❓ Waiting for your answer') : t('Thinking...'); updateStatus(true).catch(() => {}); },
  }) : null;
  // On another host the task starts with what git has there.
  const outbound = (remote, value) => remote ? [remote.note, remote.toRemote(value)].filter(Boolean).join('\n\n') : value;
  let remoteSends = Promise.resolve(); // further messages keep their order while their bases travel
  const buildArgs = (remote) => {
    const rules = remote ? `${t(REMOTE_RULES, { host: remote.host, cwd: remote.cwd })}\n${checkRules()}` : workspaceRules;
    const text = value => remote ? remote.toRemote(value) : value;
    const list = agent.buildArgs({ prompt: outbound(remote, prompt), convId, imagePath: task.resumeAfterRestart && convId ? null : imagePath,
      model, effort, bridgePath: usesClaudeBridge && !remote ? path.join(BOT_DIR, 'scripts', 'agent-bridge.mjs') : null,
      ...(remote ? { extraMcpServers: { [bridgeServerName(ENV)]: remote.mcpServer } } : {}),
      disallowedTools: disallowedTools.length ? disallowedTools : null, settings: remote ? null : guardSettings, // the hooks are scripts of this machine
      appendSystemPrompt: usesClaudeFramework ? text(leaderSystem ? `${rules}\n\n${leaderSystem}` : rules) : null, role: meta?.leader ? 'leader' : 'worker', liveStdin: useLiveStdin,
      forkSession: Boolean(usesClaudeFramework && convId && orchestra.forkTurn?.(task, convId)) });
    if (spoken && usesClaudeFramework) list.push('--include-partial-messages');
    return asks ? [...list, ...promptArgs(list)] : list;
  };
  const abandon = (reason) => { placement?.release(); closeStatus(); return dropTask(task, reason); };

  if (isTopicCtx(threadId) && (!state.contexts[makeCtxKey(chatId, threadId)] || state.contexts[makeCtxKey(chatId, threadId)].closed)) return abandon('topic');
  if (!orchestra.allows(task) || (quietAutonomy && !orchestra.autonomy.on())) return abandon();
  const proof = wantsProof(task) && !quietAutonomy ? { before: snapshot(cwd), run: createRunEvidence() } : null; // not awaited: the agent needs seconds before its first edit
  const startedAt = Date.now();
  // Status delivery and transcription can yield while the folder is removed.
  if (clientNeedsProject(projectKey)) return abandon('route');
  // The permission for the reserve ended while the task was being prepared: choose the account again.
  if (task.byGrant && !claudePool.grantUntil()) {
    closeStatus();
    startingJobs.delete(jobKey);
    return runNextTask(task);
  }
  // The pace of the night shift picked this account; if it hit its limit meanwhile, the usual choice applies.
  const paced = meta?.paceAccount;
  const marginOnly = agent.id === 'claude' ? marginFor(task, convId)?.only : undefined;
  const paceOnly = paced && !convId && claudePool.usable(paced) && !claudePool.exhaustedUntil(paced) && !keptUntil(paced) ? [paced] : marginOnly;
  // The account is chosen right before the spawn (no await in between) so concurrent starts see each other's load.
  const seatOnly = seatable(task) && !convId ? leaderAccount.only() : undefined; // a new leader session
  let subLease = agent.id === 'claude' ? claudePool.acquire({ convId, only: placement?.accounts || seatOnly || paceOnly, use: task.reserve }) : null;
  const launchOptions = token => ({
    cwd,
    env: agentEnv({ AGY_BOT_SILENT:'1', AGY_FILE_SOCKET:AGENT_FILE_SOCKET, AGY_FILE_TOKEN:token, ORBIT_INBOX_DIR:TMP_DIR, ...(meta?.leader ? { ORBIT_LEADER:'1' } : {}), ...(privacy.isPrivateAgent(agent.id) ? { AGY_CLOUD_CONTRACT:'1' } : {}), ...(agent.env || {}) }, agent.id, subLease?.sub),
    stdio:[useLiveStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  const artifacts = meta?.shortcutId ? null : artifactTracker();
  const artifactBase = projectKey !== '_root' && base === PROJECTS_DIR ? null : base;
  const fileScope = artifacts && artifactScope(artifactBase, cwd, { projectsDir: PROJECTS_DIR, managedDir: worktreesRoot(), dataDir: DATA_DIR });
  const warm = warmAgy.run({call:warmCall,conv:convId,prompt,
    key:JSON.stringify([jobKey,cwd,projectKey,agent.id,model,effort,meta?.generation,meta?.leader]),
    create:token=>({command:'/usr/bin/nice', options:launchOptions(token),
      args:['-n','10',agent.resolvedBin,...agent.buildArgs({convId,model,effort,warmVoice:true})]}),
  });
  const secret = warm?.token || randomBytes(32).toString('hex');
  const fileToken = turnNonce ? `${secret}.${turnNonce}` : secret;
  const fileReceipts = [];
  // A task saved before the mandate existed keeps its own old one; an ordinary session belongs to the present connection.
  agentFileRoutes.set(fileToken, { generation: state.orchestra.generation, ...task.orchestra, mandate: task.orchestra ? mandateOf(task.orchestra) : currentMandate(state.orchestra), receipts: fileReceipts, workId: task.workId, shortcutText:meta?.shortcutId ? task.prompt : undefined, approvedTask:task.orchestra?.ownerApproval ? task : null, token: fileToken, chatId, threadId, jobKey, projectKey, agentId: agent.id, workdir: cwd, commit: ownBranch, convId, ownerAsked: ownerTurn(task), ownerWords: ownerTurn(task) ? [...(task.orchestra?.ownerWords || []), ...(task.ownerWords || [])] : [], foreign: Boolean(task.foreign), artifacts, artifactScope: fileScope });
  if (agent.supportsAudio && meta?.leader) hearOwner(agentFileRoutes.get(fileToken), task, agent, projectKey);
  const jailed = agent.id === 'vast' && ENV.VAST_JAIL === '1' ? vastSandboxCommand(cwd, agent.resolvedBin) : null;
  // Client children must stay in the worker's group so the gateway can revoke that tenant atomically.
  const processGroup = !warm && !CLIENT && process.platform !== 'win32';
  let child = warm?.child;
  if (placement) {
    const { env } = launchOptions(secret);
    // Only a long-lived token may leave this machine; a login folder has a rotating key and stays here.
    if (env.CLAUDE_CODE_OAUTH_TOKEN && !env.ANTHROPIC_BASE_URL) child = await placement.launch({ args: buildArgs(placement), env, detached: processGroup });
    else placement.release();
    // The host did not take it: a heavy task needs a slot here, and waits for one if there is none.
    if (!child && counted && !await waitForHeavySlot(task, starting, ownsStart, () => claimHeavy(jobKey))) {
      placement.release();
      asks?.close();
      agentFileRoutes.delete(fileToken);
      subLease?.release();
      if (ownsStart()) startingJobs.delete(jobKey);
      closeStatus();
      return;
    }
    if (!child && subLease) { // it runs here after all: take the account this machine would have chosen
      subLease.release();
      subLease = claudePool.acquire({ convId, only: seatOnly || paceOnly, use: task.reserve });
    }
    if (!ownsStart()) { // stopped while the host was answering
      const abandoned = placement;
      if (child) { child.once('close', () => abandoned.finish({}).catch(() => {})); child.kill('SIGTERM'); }
      asks?.close();
      agentFileRoutes.delete(fileToken);
      subLease?.release();
      closeStatus();
      return;
    }
    if (child) agentFileRoutes.get(fileToken).remote = placement;
    else placement = null;
  }
  child ||= spawn('/usr/bin/nice', ['-n', '10', ...(jailed || []), agent.resolvedBin, ...buildArgs(null)], { ...launchOptions(secret), detached: processGroup });
  if (task.telegramVoice) {
    delete task.telegramVoice; // Persist the materialized prompt, not a pending media download.
    persistJob(jobKey, task);
  }
  child.stdin?.on('error', () => {});
  if (subLease) { child.once('close', subLease.release); child.once('error', subLease.release); }

  const initialUserUuid = useLiveStdin ? randomUUID() : null;
  // The Mini App shows the running turn: the brief at once, then the agent's messages and reasoning (see live-transcript.mjs).
  const showLive = !task.orchestra?.leader && !task.orchestra?.shortcutId && !task.orchestra?.superseded;
  const brief = String((task.orchestra && !task.audioPath ? task.prompt : displayTitle || task.prompt) || '');
  let briefLogged = false;
  const logBrief = (id) => {
    if (briefLogged || !id || !brief) return;
    briefLogged = true;
    appendLocalTranscript(DATA_DIR, id, 'user', brief);
  };
  if (showLive) {
    liveTranscript.start(jobId, { conv: convId, brief });
    logBrief(convId);
  }
  const jobObj = {
    extraWords: '', // the owner's messages added to the running turn
    jobId,
    jobKey,
    child,
    task,
    cwd,
    startedAt,
    heardAt: startedAt, // the last output of the CLI: a sign of life for the night shift
    remote: Boolean(placement),
    projectKey,
    agentId: agent.id,
    convId,
    subscription: subLease?.sub.id || null,
    parallelInTopic: Boolean(parallelInTopic),
    stopped: false,
    resetConvOnExit: false,
    steered: false,
    steerTask: null,
    processGroup,
    fileToken,
    statusMsgId,
    chatId,
    threadId,
    latestAction: t('Thinking...'),
    subagents: new Map(),
    liveStdin: useLiveStdin,
    stdinClosed: !useLiveStdin,
    unackedUserMsgIds: new Set(),
    activeBgTaskIds: new Set(),
    waitingForBackground: false,
    receivedFirstResult: false,
    canInjectLive() {
      return useLiveStdin && !task.orchestra?.silent && !jobObj.stdinClosed && !jobObj.stopped && !jobObj.steered && !jobObj.finishing && Boolean(child.stdin?.writable);
    },
    // system: words of the bot, not of the owner; they stay out of the transcript and out of what the owner asked for.
    injectLiveMessage(text, title = null, { system = false } = {}) {
      if (!jobObj.canInjectLive()) return false;
      const uuid = randomUUID();
      jobObj.unackedUserMsgIds.add(uuid);
      if (!system) jobObj.extraWords += `\n${title || text}`;
      jobObj.waitingForBackground = false;
      const send = content => child.stdin.write(`${JSON.stringify({ type: 'user', uuid, message: { role: 'user', content } })}\n`);
      if (placement) {
        const remote = placement;
        remoteSends = remoteSends.then(async () => {
          const line = await remote.update(text);
          send([line, remote.toRemote(text)].filter(Boolean).join('\n\n'));
        }).catch(error => { jobObj.unackedUserMsgIds.delete(uuid); console.error('Remote message:', error.message); });
      } else {
        try { send(text); } catch {
          jobObj.unackedUserMsgIds.delete(uuid);
          return false;
        }
      }
      if (acc.convId && !system) appendLocalTranscript(DATA_DIR, acc.convId, 'user', title || text);
      acc.action = t('Thinking...');
      updateStatus(true).catch(() => {});
      return true;
    },
  };
  activeJobs.set(jobKey, jobObj);
  startingJobs.delete(jobKey);
  if (USAGE_LEDGER_ON) meterOf(agent.id)?.begin(task.id);

  let lastStatusText = '';
  let lastEditAt = 0;
  let stderrBuf = '';

  const acc = {
    convId,
    action: t('Thinking...'),
    streamed: '',
    finalText: '',
    durationSec: null,
    status: null,
    usage: null,
    subagents: jobObj.subagents,
    onTextDelta: spoken?.delta,
    onThinking: (text) => liveTranscript.thinking(jobId, text),
    onInit(id) {
      jobObj.convId = id;
      if (task.movedToCodex && id !== task.movedToCodex) (state.codexMoved ||= {})[task.movedToCodex] = id;
      liveTranscript.bind(jobId, id);
      if (showLive) logBrief(id);
      subLease?.bind(id);
      placement?.bind(id);
      orchestra.initLeader(task.orchestra, id);
      const route = agentFileRoutes.get(fileToken);
      if (route) route.convId = id;
      for (const watch of Object.values(state.deploymentWatches)) {
        if (watch.jobKey === jobKey && !watch.convId) watch.convId = id;
      }
      saveState(state);
      if (state.jobs[jobKey]?.active?.id === task.id) {
        state.jobs[jobKey].active.explicitConvId = id;
        saveState(state);
      }
      if (isTopicCtx(threadId) && !state.contexts[makeCtxKey(chatId, threadId)]) return;
      const currentCtx = getCtx(chatId, threadId);
      const stillSelected = currentCtx.projectKey === projectKey && currentCtx.agentId === agent.id && contextHolds(currentCtx, agent, base, cwd);
      if (!task.orchestra?.leader) recordConversation(currentCtx, id, displayTitle, stillSelected && !jobObj.resetConvOnExit && !preserveMainConv, projectKey, agent.id, cwd, { id: task.id, text: task.prompt });
      if (statusMsgId) recordMsgRoutes(chatId, [statusMsgId], id, projectKey, agent.id, cwd, jobKey);
    },
    onBackgroundTasksChanged(_count, tasks) {
      jobObj.activeBgTaskIds = new Set(tasks.map((item) => item?.task_id).filter(Boolean));
    },
    onTaskStarted(evt) {
      if (evt?.task_id) jobObj.activeBgTaskIds.add(evt.task_id);
    },
    onTaskNotification(evt) {
      if (evt?.task_id) jobObj.activeBgTaskIds.delete(evt.task_id);
    },
    onUserReplay(uuid) {
      jobObj.unackedUserMsgIds.delete(uuid);
    },
    onTurnResult(evt) {
      noteTurnLimit(evt);
      if (!useLiveStdin || jobObj.stdinClosed) return;
      if (!jobObj.receivedFirstResult) {
        jobObj.receivedFirstResult = true;
        if (initialUserUuid) jobObj.unackedUserMsgIds.delete(initialUserUuid);
      }
      if ((jobObj.activeBgTaskIds.size === 0 || evt?.is_error) && jobObj.unackedUserMsgIds.size === 0) {
        if (!evt?.is_error) keep(evt?.result || acc.finalText || acc.streamed);
        jobObj.stdinClosed = true;
        try { child.stdin.end(); } catch {}
      } else if (jobObj.activeBgTaskIds.size > 0 && jobObj.unackedUserMsgIds.size === 0) {
        jobObj.waitingForBackground = true;
        acc.action = t('⏳ Waiting for background agents...');
        updateStatus(true).catch(() => {});
      }
    },
  };
  function keep(answer) {
    const text = String(answer || '').replace(/^(?:MEMORY|CARD) \{.*\}$/gm, '').trim();
    const limit = text && text !== '[QUIET]' && !unspoken && !jobObj.steered && !jobObj.stopped ? replyLimit(task, jobObj.extraWords) : null;
    if (limit) keepReply(task, { text, limit, chatId, threadId, convId: acc.convId || convId || null, projectKey, agentId: agent.id, workdir: cwd, jobKey, replyToMsgId: replyToMsgId || null });
  }
  // The limit is known from the answer, the process may live on for its background commands: other work must not start on
  // this account meanwhile, and the wait for those commands is bounded.
  const limitWait = createLimitWait({ waitMs: limitBgWaitMs(task), maxMs: task.orchestra?.leader ? limitBgWaitMs(task) : Math.max(LIMIT_BG_MAX_MS, limitBgWaitMs(task)),
    running: () => jobObj.activeBgTaskIds.size, cpu: () => (placement ? null : treeCpu(child.pid)), stop: stopLimited });
  function noteTurnLimit(evt) {
    const text = String(evt?.result || '');
    const hit = agent.id === 'claude' && evt?.is_error && text.length < 600
      ? detectLimit({ exitCode: 1, text: `${acc.cliError || ''}\n${text}`, rateLimit: acc.rateLimit }) : null;
    if (!hit) {
      jobObj.limitAt = jobObj.limitSince = null;
      if (!evt?.is_error) acc.cliError = null; // the account was reset meanwhile and the session went on
      limitWait.clear();
      return;
    }
    jobObj.limitAt = Date.now();
    jobObj.limitSince ||= jobObj.limitAt;
    if (subLease) claudePool.markExhausted(subLease.sub.id, hit.source === 'fallback' ? null : hit.until);
    if (jobObj.activeBgTaskIds.size) acc.action = t('⏸ {agent} limit: waiting for the background commands to finish', { agent: agentTitle(agent.id) });
    limitWait.start();
  }
  function stopLimited(count) {
    if (jobObj.stopped || jobObj.steered || jobObj.finishing) return;
    const minutes = Math.max(1, Math.round((Date.now() - jobObj.limitSince) / 60_000));
    if (meta?.ownerApproval) { // half a deploy is worse than a long one: only the owner stops it
      tgSend(chatId, threadId, t('⏸ [{tag}] The {agent} limit is on, and the approved operation still has a process running after {minutes} min. I am not stopping it. The Stop button ends it.', { tag: formatTag(acc.convId), agent: agentTitle(agent.id), minutes }),
        { reply_markup: { inline_keyboard: [[{ text: t('⏹ Stop'), callback_data: `stopj:${jobId}` }]] } }).catch(() => null);
      return;
    }
    if (count && !limitParkable(task)) { // nothing continues this one: no promise that it will
      tgSend(chatId, threadId, t('⏹ [{tag}] The {agent} limit is on. The background commands did not finish within {minutes} min and were stopped. Nothing restarts them by itself.', { tag: formatTag(acc.convId), agent: agentTitle(agent.id), minutes })).catch(() => null);
    } else if (count) {
      jobObj.limitCut = t('[The background commands of the previous run were stopped: they did not finish within {minutes} min after the limit. Check their output and start them again if they are still needed.]', { minutes });
      tgSend(chatId, threadId, t('⏹ [{tag}] The {agent} limit is on. The background commands did not finish within {minutes} min and were stopped. The session is told to check them.', { tag: formatTag(acc.convId), agent: agentTitle(agent.id), minutes })).catch(() => null);
    }
    signalJob(jobObj, 'SIGTERM');
    jobObj.limitKillTimer = setTimeout(() => signalJob(jobObj, 'SIGKILL'), 10_000);
    jobObj.limitKillTimer.unref();
  }
  if (useLiveStdin && initialUserUuid) {
    jobObj.unackedUserMsgIds.add(initialUserUuid);
    try {
      child.stdin.write(`${JSON.stringify({ type: 'user', uuid: initialUserUuid, message: { role: 'user', content: outbound(placement, prompt) } })}\n`);
    } catch {}
  }

  // Use the same contextual buttons for live loop replies and the final answer.
  const replyMarkup = (running = false) => {
    const rows = [];
    if (running) rows.push([{ text: t('⏹ Stop'), callback_data: `stopj:${jobId}` }]);
    if (task.orchestra?.leader && orchestra.enabled()) {
      return { inline_keyboard: [...rows, ...orchestra.buttons(ctx)] };
    }
    const historyPrefix = acc.convId && acc.convId.length <= 45 ? `histc:${acc.convId}:` : 'hist:';
    if (parallelInTopic && acc.convId && acc.convId.length <= 45) {
      rows.push([{ text: t('📖 Chat history'), callback_data: `${historyPrefix}0` }, { text: t('📝 Changes (diff)'), callback_data: 'diff' }]);
      rows.push([{ text: t('📌 Make primary'), callback_data: `pinconv:${acc.convId}` }]);
    } else {
      rows.push([{ text: t('📂 Project: {label}', { label: label.slice(0, 18) }), callback_data: 'projects' }, { text: `🧠 ${agent.shortName}`, callback_data: 'agents' }]);
      rows.push([{ text: t('📖 Chat history'), callback_data: `${historyPrefix}0` }, { text: t('📝 Changes (diff)'), callback_data: 'diff' }]);
    }
    const currentCtx = isTopicCtx(threadId) && !state.contexts[makeCtxKey(chatId, threadId)] ? null : getCtx(chatId, threadId);
    if (currentCtx?.isTopic && currentCtx.isTemp) rows.push([
      { text: t('🔒 Close topic'), callback_data: 'topic_close' },
      { text: t('🗑 Delete topic'), callback_data: 'topic_del_ask' },
    ]);
    return { inline_keyboard: rows };
  };

  // /loop may keep the Claude process alive for hours. Deliver completed assistant
  // messages before exit instead of showing only their last 450 characters.
  const liveTexts = [];
  const pendingLive = new Set();
  let liveSendQueue = Promise.resolve();
  // The orchestrator's long reply goes back to its session once (a fork: the history does not grow, and no tool can run).
  let askedShorter = false;
  const sayShorter = async (text) => {
    askedShorter = true;
    const run = { convId: acc.convId, streamed: '', finalText: '', durationSec: null, status: null, usage: null, subagents: new Map() };
    const began = Date.now();
    const args = agent.buildArgs({ prompt: text, convId: acc.convId, model, effort, bridgePath: usesClaudeBridge ? path.join(BOT_DIR, 'scripts', 'agent-bridge.mjs') : null,
      disallowedTools: disallowedTools.length ? disallowedTools : null,
      settings: { ...guardSettings, hooks: { ...guardSettings?.hooks, PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'exit 2' }] }] } },
      appendSystemPrompt: leaderSystem ? `${workspaceRules}\n\n${leaderSystem}` : workspaceRules, role: 'leader', liveStdin: false, forkSession: true });
    try {
      // A token of its own that no route knows: the bot refuses every tool call of this run.
      return await runOnce({ bin: agent.resolvedBin, args, env: launchOptions(randomBytes(32).toString('hex')).env, cwd, acc: run,
        parseLine: (line, into) => agent.parseLine(line, into) });
    } finally {
      if (USAGE_LEDGER_ON && run.usage) {
        try {
          usageLedger.append(buildRecord({ acc: run, startedAt: began, endedAt: Date.now(), workId: task.workId, parentWork: task.orchestra?.parentWork, project: projectKey,
            title: '', type: task.workType, effort, model, sub: subLease?.sub.id, agent: 'claude', ok: run.status !== 'ERROR', orchestra: true, fork: acc.convId }));
        } catch (err) { console.error('Usage ledger:', err.message); }
      }
    }
  };
  // -> null when the reply goes as it is (not the orchestrator's chat turn, or the owner asked for a long one).
  const shorten = async (body) => {
    const limit = body === '[QUIET]' ? null : replyLimit(task, jobObj.extraWords);
    if (!limit) return null;
    const ask = !askedShorter && agent.id === 'claude' && acc.convId && !drainingForRestart ? sayShorter : null;
    const brief = await shortenReply(body, { limit, ask });
    if (brief.outcome !== 'kept') console.log(JSON.stringify({ event: 'reply.short', limit, chars: body.length, sent: brief.short.length, outcome: brief.outcome }));
    return brief;
  };

  const queueLiveReply = (text) => {
    liveSendQueue = liveSendQueue.then(async () => {
      if (jobObj.steered || jobObj.stopped) return;
      const body = text.replace(/^MEMORY \{.*\}$/gm, '').trim();
      if (!body || (task.orchestra?.automatic && body === '[QUIET]')) return;
      const first = liveTexts.length === 0;
      const elapsed = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const header = liveHeader({ title: statusTitleText, project: formatTag(acc.convId), elapsedSec: elapsed });
      const brief = await shorten(body);
      const said = brief ? brief.text : body;
      const shown = voiceTask && !transcriptPrefix && !Array.isArray(said) ? quoteVoiceLead(said) : said;
      const folded = Array.isArray(said) ? said : brief ? null : foldReply(body), lead = `${header}\n\n${first ? transcriptPrefix : ''}`;
      const ids = await sendFormatted(chatId, threadId, folded ? [lead + folded[0], ...folded.slice(1)] : `${lead}${shown}`, replyMarkup(true), first ? replyToMsgId : null, body, brief?.spoken);
      if (!ids.length) return;
      liveTexts.push(body);
      if (jobObj.stdinClosed) dropKeptReply(task);
      if (acc.convId) recordMsgRoutes(chatId, ids, acc.convId, projectKey, agent.id, cwd, jobKey);
      acc.action = t('🔄 Resuming work...');
      await updateStatus(true);
    }).catch((err) => console.error('Live reply delivery failed:', err));
  };
  const scheduleLiveReply = (text) => {
    if (quietCheck || task.orchestra?.callId) return;
    // Short calls keep their usual single answer+footer; a continuing loop sends after this grace.
    const timer = setTimeout(() => { pendingLive.delete(timer); queueLiveReply(text); }, 1500);
    pendingLive.add(timer);
  };

  const typing = () => tg('sendChatAction', { chat_id:chatId, ...threadExtra(threadId), action:'typing' }, { priority: 'typing' }).catch(() => {});
  const typingInterval = quietCheck ? null : setInterval(typing, 4500);
  if (!quietCheck) typing();

  async function updateStatus(force = false) {
    jobObj.latestAction = acc.action;
    if (!statusMsgId) return;
    const now = Date.now();
    if (!force && now - lastEditAt < tgScheduler.statusIntervalMs(chatId)) return;
    const elapsed = Math.max(1, Math.round((now - startedAt) / 1000));
    const lastWords = liveTexts.length ? liveTexts[liveTexts.length - 1] : acc.streamed;
    const helpers = [...jobObj.subagents.values()].map((item) => `${item.name} · ${item.model} · ${item.effort}: ${item.action}`);
    const nextText = renderStatus({ ...statusBase(elapsed, acc), action: acc.action, helpers, note: siblingNote, last: lastWords });
    if (nextText === lastStatusText) return;
    lastStatusText = nextText;
    lastEditAt = now;
    try {
      await tg('editMessageText', {
        chat_id: chatId,
        message_id: statusMsgId,
        text: nextText,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: t('⏹ Stop'), callback_data: `stopj:${jobId}` }]] },
      }, { priority: force ? 'normal' : 'status', key: `st:${chatId}:${statusMsgId}` });
    } catch {}
  }

  // The first status went out before the host was chosen. A run shorter than the edit interval would never name it.
  if (placement) updateStatus(true).catch(() => {});

  let stdoutLineBuf = '';
  child.stdout.on('data', (chunk) => {
    jobObj.heardAt = Date.now();
    stdoutLineBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutLineBuf.indexOf('\n')) !== -1) {
      let line = stdoutLineBuf.slice(0, nl).trim();
      stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
      if (placement) line = line.replaceAll(placement.cwd, cwd); // the owner sees the paths of this machine
      if (!line || asks?.feed(line)) continue;
      try {
        proof?.run.line(line);
        const before = acc.streamed.length;
        agent.parseLine(line, acc);
        if (acc.streamed.length > before && isLimitLine(acc.streamed.slice(before))) { // not the agent's words
          acc.cliError = acc.streamed.slice(before).trim();
          acc.streamed = acc.streamed.slice(0, before);
        }
        if (acc.streamed.length > before) liveTranscript.assistant(jobId, acc.streamed.slice(before), { append: Boolean(agent.streamsDeltas) });
        if (spoken && acc.streamed.length > before) spoken.block(acc.streamed);
        if (usesClaudeFramework && acc.streamed.length > before) scheduleLiveReply(acc.streamed.slice(before));
        updateStatus();
      } catch {}
    }
  });

  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
    if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
  });

  const exitCode = await new Promise((resolve) => {
    child.on('close', (code) => resolve(code));
    child.on('error', (err) => { stderrBuf += `\n${err.message}`; resolve(1); });
  });
  if (placement) { // commits and files come home before anything looks at the worktree
    jobObj.finishing = true;
    const notice = await placement.finish({ convId: acc.convId || convId, claudeDir: subLease?.sub.configDir || path.join(HOME, '.claude') });
    if (notice) remoteNotices.push(notice);
  }
  const remoteText = [...new Set(remoteNotices.map(remoteNotice))].join('\n');
  if (remoteText) await tgSend(chatId, threadId, remoteText).catch(() => null);

  asks?.close();
  limitWait.clear();
  clearTimeout(jobObj.limitKillTimer);
  clearInterval(typingInterval);
  if (subLease && acc.convId) subLease.bind(acc.convId); // resume may report a new id: keep it on the same account
  if (subLease && acc.convId && task.movedFrom && !task.reserve) claudePool.recordMove(task.movedFrom, acc.convId);
  for (const timer of pendingLive) clearTimeout(timer); // short calls use their original final message
  pendingLive.clear();
  jobObj.finishing = true;
  // Even if the CLI exited gracefully, don't leave its subprocesses writing into the same session.
  if (jobObj.processGroup && (jobObj.steered || jobObj.stopped || jobObj.handover)) signalJob(jobObj, 'SIGKILL');
  clearTimeout(jobObj.steerKillTimer);
  clearTimeout(jobObj.stopKillTimer);
  if (!jobObj.steered) await liveSendQueue; // normal footer must not overtake the live response
  const wasStopped = jobObj.stopped;
  const wasSteered = jobObj.steered;
  const nextSteerTask = jobObj.steerTask;
  if (acc.rateLimit && agent.id === 'claude') { recordLimitUsage(state, acc.rateLimit, acc.rateLimitAt ?? Date.now(), subLease?.sub.id || null); saveState(state); } // windows reported by the CLI
  if (['claude', 'codex', 'agy'].includes(agent.id) && USAGE_LEDGER_ON) {
    // One line per run: numbers and ids only, no prompt or answer text.
    // The Codex CLI itself counts cached tokens inside the input; the ledger keeps them apart, as Claude Code reports them.
    const usage = agent.id === 'codex' && !agent.claudeFramework && acc.usage ? { ...acc.usage, input: Math.max(0, acc.usage.input - acc.usage.cacheRead) } : acc.usage;
    const line = { acc: { ...acc, usage }, startedAt, endedAt: Date.now(), workId: task.workId, parentWork: task.orchestra?.parentWork, project: projectKey,
      title: '', type: task.workType, effort, model, sub: subLease?.sub.id, agent: agent.id, run: task.orchestra?.backlogRun, task: task.id, stopped: wasStopped,
      fork: task.orchestra?.forkTurn && convId && acc.convId !== convId ? convId : null,
      ok: exitCode === 0 && acc.status !== 'ERROR', orchestra: Boolean(task.orchestra) };
    // The answer does not wait for the reading of the Codex or Antigravity window.
    const meter = meterOf(agent.id);
    if (!meter) recordRun(line);
    else {
      unwritten.add(line);
      void meter.end(task.id).catch(() => null).then((mark) => {
        if (unwritten.delete(line)) recordRun({ ...line, [agent.id === 'codex' ? 'cx' : 'ag']: mark });
      });
    }
  }
  // The CLI no longer has the session we tried to resume: retry once in a fresh thread of the same chat.
  const staleRetry = Boolean(!wasStopped && !wasSteered && !drainingForRestart && !task.freshRetry && convId && exitCode !== 0 &&
    !(acc.finalText || acc.streamed).trim() && isStaleResumeError(stderrBuf, acc.finalText));
  let limitHold = null, freeSeat = null;
  const handover = Boolean(jobObj.handover && task.reserve && !wasStopped && !wasSteered && !(exitCode === 0 && acc.finalText));
  if (!staleRetry && !wasSteered && !wasStopped && !handover) {
    // An explicit quota with an unambiguous reset time pauses only the automatic ticks of this agent.
    const shortText = (acc.finalText || acc.streamed).trim();
    const quotaStderr = `${stderrBuf}\n${acc.cliError || ''}`;
    const limitAt = jobObj.limitAt || Date.now(); // "resets 2:30am" counts from the answer, not from the end of the process
    const quota = exitCode !== 0 && shortText.length < 600 ? detectQuota(exitCode, quotaStderr, shortText, limitAt) : null;
    // Any of the limit wordings ("5-hour", weekly, Opus ...): the exact reset from the CLI event, else the text, else +5 h.
    const limit = exitCode !== 0 || acc.status === 'ERROR' ? detectLimit({ exitCode, status: acc.status, stderr: quotaStderr, text: shortText.length < 600 ? shortText : '', rateLimit: acc.rateLimit, now: limitAt }) : null;
    if (limit && limitRepeatable(task)) {
      const seat = task.reserve ? null : subLease && seatable(reseatTask(task)) ? claudePool.freeSub(subLease.sub.id) : null;
      // What was delivered to the leader exists only in this task: it waits however many limits it takes. Any other session
      // that keeps hitting the limit is an ordinary failure.
      const delivered = Boolean(task.orchestra?.leader && (task.orchestra.from || task.orchestra.deliveryId));
      const mayWait = LIMIT_ON && (acc.convId || convId || task.orchestra?.leader) && (delivered || (limitStore(state).entries[jobKey]?.attempts || 0) < 6);
      if (seat || mayWait) { limitHold = limit; freeSeat = seat; }
    }
    // The account that hit its limit is skipped for new sessions until the reset; the session itself stays on it.
    if (subLease && limit) {
      const until = limitHold || limit.source !== 'fallback' ? limit.until : null;
      if (!until || until > Date.now()) claudePool.markExhausted(subLease.sub.id, until); // it may have reset while background commands ran
      console.log(`Claude subscription ${subLease.sub.id}: limit reached`);
    } else if (subLease && exitCode === 0 && shortText) {
      claudePool.clearExhausted(subLease.sub.id);
      if (limitStore(state).entries[jobKey]) limitStore(state).entries[jobKey].attempts = 0; // only pauses in a row count
    }
    // Automatic ticks of the agent pause only when no other account can take them.
    const agentHeld = !subLease || claudePool.snapshot().every((sub) => sub.disabled || sub.reserve || sub.exhaustedUntil);
    const providerUntil = limitHold?.until ?? quota?.until ?? (agent.id === 'codex' ? limit?.until : null);
    // A run on the reserve says nothing about the ordinary accounts.
    if (task.reserve) { /* no provider-wide pause and no release of one */ }
    else if (providerUntil && agentHeld && recordQuotaHold(state, agent.id, providerUntil)) saveState(state);
    else if (exitCode === 0 && shortText && (!acc.status || acc.status === 'SUCCESS') && clearQuotaHold(state, agent.id)) saveState(state);
    // Not repeated: everyone gets the reason in plain words, the CLI line goes nowhere.
    if (limit && !limitHold && detectQuota(1, '', shortText)) {
      acc.finalText = limitNotice(task, { agent: agentTitle(agent.id), reset: limit.source === 'fallback' ? '' : clockText(limit.until, QUOTA_TZ) });
    }
  }
  if (!staleRetry && !wasSteered && !drainingForRestart && !task.orchestra?.superseded) {
    const failed = (typeof exitCode === 'number' && exitCode !== 0) || Boolean(acc.status && acc.status !== 'SUCCESS');
    const done = exitCode === 0 && !failed && Boolean((acc.finalText || acc.streamed).trim());
    const outcome = limitHold || handover ? null : wasStopped ? 'stopped' : failed ? 'failed' : done ? 'success' : null;
    if (outcome) { recordOutcome(state.restartLog, task, outcome); saveState(state); }
  }
  agentFileRoutes.delete(fileToken);
  const fileReceipt = artifactReceipt(artifacts);
  spoken?.finish(wasStopped || wasSteered ? t('Stopped') : (acc.finalText || acc.streamed).trim() || t('CLI error'));
  // A limit pause is not a result: nothing goes to the orchestrator, its memory or the delivery route one by one.
  if (staleRetry) {
    // Not a result: the task is rerun below, nothing goes to the orchestrator or the chat as a failure.
  } else if (!wasSteered && !task.orchestra?.superseded && !limitHold && !handover) {
    const rawAnswer = (acc.finalText || acc.streamed).trim();
    const ok = !wasStopped && exitCode === 0 && (!acc.status || acc.status === 'SUCCESS') && Boolean(rawAnswer);
    if (meta?.shortcutId) jarvis.complete(meta.shortcutId,rawAnswer.replace(/^MEMORY .*$/gm,'').trim(),ok);
    let handed = false;
    if (ok) keep(rawAnswer);
    await orchestra.finish(task, acc.convId || convId, [wasStopped ? t('Stopped') : rawAnswer || t('CLI error'), remoteText].filter(Boolean).join('\n\n'), ok, wasStopped ? 'stopped' : undefined, { streamed: acc.streamed, fileReceipt, cwd, receipts: fileReceipts, account: jobObj.subscription })
      .then(() => { handed = true; }).catch(error => console.error('Orchestra completion:', error.message));
    // The orchestrator has the result: from here a restart must not run the task again, whatever happens to its message.
    const saved = state.jobs[jobKey]?.active;
    if (handed && (meta?.backlogRun || meta?.replyTo === 'orchestrator') && saved?.id === task.id) { saved.reported = true; saveState(state); }
  }
  if (cwd !== base) noteFinishedWorktree(projectKey, cwd);
  if (wasSteered && !wasStopped && nextSteerTask && replacesDelegated(task, nextSteerTask)) reportDropped([task], 'replaced');
  activeJobs.delete(jobKey);
  liveTranscript.finish(jobId);
  if (agent.id === 'vast') touchVast();
  const topicKey = makeCtxKey(chatId, threadId);
  const topic = state.contexts[topicKey];
  if (topic?.closed || state.pendingWorktreeCleanup?.[topicKey]?.length) {
    await reportWorktreeCleanup(chatId, cleanupOwnedWorktrees(topicKey));
  }
  if (isTopicCtx(threadId) && !state.contexts[topicKey]) {
    if (acc.convId) recordConversation(ctx, acc.convId, displayTitle, false, projectKey, agent.id);
    if (acc.usage) recordUsage(acc.convId, acc.usage);
    return;
  }

  const latestCtx = getCtx(chatId, threadId);
  if (acc.convId) {
    const stillSelected = latestCtx.projectKey === projectKey && latestCtx.agentId === agent.id && contextHolds(latestCtx, agent, base, cwd);
    if (!task.orchestra?.leader) recordConversation(latestCtx, acc.convId, displayTitle, stillSelected && !jobObj.resetConvOnExit && !preserveMainConv, projectKey, agent.id, cwd, { id: task.id, text: task.prompt });
  }
  if (acc.usage) {
    recordUsage(acc.convId, acc.usage);
  }

  const statusDeletion = closeStatus();
  if (!wasSteered) await statusDeletion;

  const totalSec = acc.durationSec != null
    ? acc.durationSec.toFixed(1)
    : ((Date.now() - startedAt) / 1000).toFixed(1);

  const tag = formatTag(acc.convId);
  const footerMarkup = replyMarkup();

  if (wasSteered && nextSteerTask && !wasStopped) {
    dropKeptReply(task); // replaced by the new instruction: it never reaches the chat
    if (acc.convId && nextSteerTask.explicitConvId == null) nextSteerTask.explicitConvId = acc.convId;
    if (parallelInTopic) {
      nextSteerTask.parallelInTopic = true;
      nextSteerTask.preserveMainConv = true;
    }
    if (drainingForRestart) {
      getQueue(jobKey).unshift(nextSteerTask);
      persistJob(jobKey, null);
      return;
    }
    nextSteerTask.fastSteer = true;
    await runNextTask(nextSteerTask);
    return;
  } else if (task.orchestra?.superseded || task.orchestra?.shortcutId || unspoken) {
    // Background backlog and planning turns surface through the review card, not raw Telegram replies.
  } else if (limitHold || handover) {
    // The owner gets one edited summary for all paused sessions instead of a message from each of them.
  } else if (wasStopped) {
    const sent = await tgSend(chatId, threadId, t('⏹ Stopped · {tag} · {time}', { tag, time: humanDuration(totalSec) }), {
      ...(replyToMsgId ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {}),
      reply_markup: footerMarkup,
    }).catch(() => null);
    if (sent?.message_id && acc.convId) recordMsgRoutes(chatId, [sent.message_id], acc.convId, projectKey, agent.id, cwd);
  } else if (exitCode !== 0 && !acc.finalText && !acc.streamed.trim() &&
      detectQuota(exitCode, stderrBuf) && (acc.convId || convId)) {
    const quota = detectQuota(exitCode, stderrBuf);
    const pause = recordQuotaPause(state, { ...task, workdir: cwd, agentId: agent.id }, { convId: acc.convId || convId, resetHint: quota.resetHint, until: quota.until,
      project: safeProject(projectKey) });
    saveState(state);
    await tgSend(chatId, threadId, quotaMessage(pause, QUOTA_TZ), { reply_markup: quotaButtons(pause) }).catch(() => null);
  } else if (exitCode !== 0 && !acc.finalText && !acc.streamed.trim()) {
    // The reason is in the last lines; the whole output goes to the journal.
    if (stderrBuf.trim()) console.error(JSON.stringify({ event: 'agent.launch', agent: agent.id, exitCode, stderr: redact(stderrBuf.trim()).slice(-800) }));
    const errSnippet = redact(stderrBuf.trim()).split('\n').filter((line) => line.trim() && !/^\s*at /.test(line)).slice(-3).join('\n').slice(-300) || t('Exit code: {exitCode}', { exitCode });
    const failure = WORKER_MODE && !ADMIN_MODE
      ? clientLaunchFailure(stderrBuf)
      : t('❌ {tag}: the agent did not start.\n{errSnippet}\n\nIf an old chat is broken, press /new.', { tag, errSnippet });
    const sent = await tgSend(chatId, threadId, failure, {
      ...(replyToMsgId ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {}),
      reply_markup: footerMarkup,
    }).catch(() => null);
    if (sent?.message_id && acc.convId) recordMsgRoutes(chatId, [sent.message_id], acc.convId, projectKey, agent.id, cwd);
    if (!staleRetry) noteResult(task, { kind: 'failed', convId: acc.convId || convId, projectKey, agentId: agent.id, messageId: sent?.message_id || null, workdir: cwd, text: failure });
  } else {
    const cleaned = (acc.finalText || acc.streamed).replace(/^MEMORY \{.*\}$/gm, '').trim();
    const body = (task.orchestra?.replyTo === 'orchestrator' ? stripEvidence(cleaned) : cleaned) || t('(reply is empty)');
    if (acc.convId) {
      logBrief(acc.convId); // normally written at the start; this covers a conversation id that only appeared at the end
      appendLocalTranscript(DATA_DIR, acc.convId, 'assistant', body);
    }
    const statusIcon = exitCode !== 0 || (acc.status && acc.status !== 'SUCCESS') ? '⚠️' : '✅';
    const replyHint = parallelInTopic && acc.convId ? t('↩️ Replying to this message will continue this chat') : '';
    // A long-lived /loop already sent its assistant messages. Send only the footer on exit,
    // except when the result contains new text that did not arrive in an assistant event.
    const finalText = acc.finalText.trim();
    const alreadyDelivered = liveTexts.length > 0 && (!finalText || finalText === liveTexts.at(-1) || finalText === acc.streamed.trim());
    const footer = replyFooter({ ok: statusIcon === '✅', tag, seconds: totalSec, hint: replyHint, undelivered: artifacts ? artifacts.unconfirmed + artifacts.pending : 0, alone: alreadyDelivered });
    const quietReply = task.orchestra?.automatic && body === '[QUIET]';
    const brief = !alreadyDelivered && !quietReply && statusIcon === '✅' ? await shorten(body) : null;
    const said = brief && !Array.isArray(brief.text) ? brief.text : body;
    const shown = `${transcriptPrefix}${voiceTask && !transcriptPrefix ? quoteVoiceLead(said) : said}`;
    const withFooter = () => {
      const folded = Array.isArray(brief?.text) ? [...brief.text] : brief ? null : foldReply(body);
      if (!folded) return `${shown}\n\n${footer}`;
      if (transcriptPrefix) folded[0] = `${transcriptPrefix}${folded[0]}`;
      folded[folded.length - 1] += `\n\n${footer}`;
      return folded;
    };
    let sentIds = [], undelivered = false;
    // A deleted topic or a refusal of Telegram must not leave the finished task "in work": it would be run again.
    try {
      const card = proof && !staleRetry && !quietReply ? await proofs.finish({ before: proof.before, run: proof.run.result(), ok: statusIcon === '✅', reply: cleaned,
        delivered: alreadyDelivered || Boolean(transcriptPrefix), shownAbove: alreadyDelivered && !foldReply(body), receipts: fileReceipts, shared: Boolean(sibling || findOtherJobInSameCwd(jobKey, cwd)), label: getProjectLabel(projectKey), footer: replyFooter({ tag, seconds: totalSec }).slice(1).trim(),
        session: { chatId, threadId, convId: acc.convId || convId || null, projectKey, agentId: agent.id, jobKey, workdir: cwd } }) : null;
      if (card) {
        // A reply that does not fit into the card goes first, as before; the card closes the task.
        if (!card.folded && !alreadyDelivered) sentIds = await sendFormatted(chatId, threadId, foldReply(body, { lead: false }) && !transcriptPrefix ? foldReply(body, { lead: false }) : shown, undefined, replyToMsgId);
        sentIds.push(...await sendProofCard(chatId, threadId, card, sentIds.length || alreadyDelivered ? null : replyToMsgId, body,
          footerMarkup.inline_keyboard.filter((row) => row.some((b) => b.callback_data === 'topic_close'))));
      } else if (!quietReply) sentIds = await sendFormatted(chatId, threadId, alreadyDelivered ? footer : withFooter(), footerMarkup, alreadyDelivered ? null : replyToMsgId, alreadyDelivered ? '' : body, brief?.spoken);
    } catch (error) {
      undelivered = true;
      console.error(JSON.stringify({ event: 'reply.undelivered', jobKey, error: redact(String(error?.message || error)).slice(0, 200) }));
    }
    if (sentIds.length) dropKeptReply(task);
    if (acc.convId && sentIds.length) recordMsgRoutes(chatId, sentIds, acc.convId, projectKey, agent.id, cwd, jobKey);
    if ((sentIds.length || undelivered) && !staleRetry) noteResult(task, { kind: exitCode !== 0 || (acc.status && acc.status !== 'SUCCESS') ? 'failed' : 'result',
      convId: acc.convId || convId, projectKey, agentId: agent.id, messageId: sentIds[0] || null, workdir: cwd, text: body });
    // Voice in -> voice out (per chat/topic switch, off by default). The text is already delivered; the voice follows it.
    if (voiceTask && !privacy.isPrivateAgent(agent.id) && !privacy.sealed(projectKey) && listenSvc && sentIds.length && !alreadyDelivered && !task.orchestra?.automatic && !task.orchestra?.voice &&
        exitCode === 0 && voiceReplyOn(chatId, threadId) && listenSvc.available(listenVoice())) {
      speakInto(chatId, threadId, brief?.spoken || body, sentIds[0]);
    }
  }

  if (staleRetry) {
    console.log(JSON.stringify({ event: 'resume.stale', agent: agent.id, convId, where: 'retry' }));
    // Forget the dead id everywhere it is stored, so neither this task nor the queue behind it resumes it again.
    const dead = convId;
    orchestra.forgetSession(dead);
    for (const [key, id] of Object.entries(state.conversations)) if (id === dead) delete state.conversations[key];
    for (const c of Object.values(state.contexts || {})) if (c?.convId === dead) c.convId = null;
    for (const list of Object.values(state.history || {})) {
      const i = Array.isArray(list) ? list.findIndex((c) => c.id === dead) : -1;
      if (i >= 0) list.splice(i, 1);
    }
    for (const queued of getQueue(jobKey)) if (queued.explicitConvId === dead) queued.explicitConvId = null;
    const tail = loadTranscript(dead, DATA_DIR).slice(-4);
    const retry = { ...task, id: taskSeq++, explicitConvId: null, freshRetry: true, resumeAfterRestart: false, quotaContinuation: false,
      prompt: freshThreadPrompt(task.prompt, tail) };
    saveState(state);
    await tgSend(chatId, threadId, t('⚠️ {tag}: the previous session could not be resumed. Continuing the task in a new session.', { tag }),
      replyToMsgId ? { reply_parameters: { message_id: replyToMsgId, allow_sending_without_reply: true } } : {}).catch(() => null);
    persistJob(jobKey, retry);
    await runNextTask(retry);
    return;
  }
  // The reserve ran out too: the task goes back to waiting for an ordinary account, it is never resumed on the reserve.
  // The same when the owner's permission for the shift ended in the middle of a run.
  // Under the switch a run cut off on the reserve waits there with its session.
  const waitsOnReserve = Boolean(limitHold && task.reserve && !task.byGrant && !task.button && !task.orchestra?.leader &&
    claudePool.manual().tasks && !(claudePool.manual().spill > Date.now()));
  if ((limitHold || handover) && task.reserve && !waitsOnReserve) {
    const { reserve: account, button, byGrant, ...rest } = task;
    const retry = { ...reseatTask({ ...rest, id: taskSeq++, quotaContinuation: true }), waited: true };
    // From here the ordinary account goes first again.
    if (retry.orchestra?.preferReserve) retry.orchestra = { ...retry.orchestra, preferReserve: undefined };
    if (jobObj.limitCut) retry.prompt = `${jobObj.limitCut}\n\n${retry.prompt}`;
    if (!byGrant && (button || !noteReserveSpent())) await tgSend(chatId, threadId, t('⏸ The reserve account {account} hit its limit. The task goes to the ordinary account.', { account })).catch(() => null);
    persistJob(jobKey, retry);
    if (!drainingForRestart) await runNextTask(retry); // else it starts after the restart
    return;
  }
  if (freeSeat) {
    // The owner may have moved the leader while this reply was running: then it is already where it should be.
    if (sameSeat(state.orchestra, task.orchestra) && leaderAccount.seat(freeSeat)) announceLeaderMove(subLease.sub.id, freeSeat);
    const retry = reseatTask({ ...task, id: taskSeq++, quotaContinuation: true });
    if (jobObj.limitCut) retry.prompt = `${jobObj.limitCut}\n\n${retry.prompt}`;
    persistJob(jobKey, retry);
    if (!drainingForRestart) await runNextTask(retry); // else the saved task starts after the restart
    return;
  }
  if (limitHold) {
    // The paused session becomes the head of its queue; whatever waits behind it stays behind it.
    const { ownerApproval, ...route } = task.orchestra || {};
    const resumeConv = acc.convId || convId;
    // A leader turn whose session is not the leader's (a fork, or the leader moved meanwhile) cannot be resumed there:
    // it waits with its own text.
    const anew = task.orchestra?.leader && (task.orchestra.forkTurn || !resumeConv || state.orchestra.convId !== resumeConv);
    const cont = anew ? reseatTask({ ...task, id: taskSeq++, quotaContinuation: true }) : {
      id: taskSeq++, jobKey, chatId, threadId, projectKey, agentId: agent.id, workdir: cwd,
      prompt: limitContinuePrompt(), displayTitle: t('Continue after the limit reset'),
      workId: task.workId, workType: task.workType,
      explicitConvId: resumeConv, quotaContinuation: true, quiet: true, preserveMainConv: true, isForumChat: task.isForumChat,
      parallelInTopic: Boolean(parallelInTopic), jobKeyOverride: jobKey, projectKeyOverride: projectKey, agentIdOverride: agent.id, workdirOverride: cwd,
      ...(task.orchestra ? { orchestra: route } : {}),
      ...(task.movedFrom ? { movedFrom: task.movedFrom } : {}),
      ...(task.foreign ? { foreign: true } : {}), // somebody else's words stay marked when the turn is replayed
      ...(task.orchestra?.leader || claudePool.reserveId() ? { originalPrompt: task.originalPrompt || task.prompt } : {}),
    };
    if (jobObj.limitCut) cont.prompt = `${jobObj.limitCut}\n\n${cont.prompt}`;
    if (waitsOnReserve) { cont.reserveWait = true; noteReserveSpent(); }
    holdForLimit(cont, { convId: anew ? state.orchestra.convId || null : resumeConv, until: limitHold.until, limitKind: limitHold.kind, source: waitsOnReserve ? 'reserve' : limitHold.source,
      sub: subLease?.sub.id || null, kind: 'resume', label: safeProject(projectKey), title: task.displayTitle || task.prompt });
    console.log(JSON.stringify({ event: 'limit.hold', jobKey, until: limitHold.until, source: limitHold.source, kind: limitHold.kind }));
    if (task.orchestra?.leader && !task.resumeAfterRestart) {
      const waitingOwner = isOwnerLeaderTurn(task) ? task : getQueue(jobKey).find(isOwnerLeaderTurn);
      if (waitingOwner) {
        const entry = limitStore(state).entries[jobKey];
        await orchestra.notifyLimit(latestCtx, {
          agentId: agent.id,
          limitKind: limitHold.kind,
          until: limitHold.until,
          episodeAt: entry?.at ?? null,
          account: limitAccount(agent.id, subLease?.sub.id),
          replyToMsgId: waitingOwner.userMsgId || waitingOwner.replyToMsgId || null,
          actor: OWNER_ID,
        });
      }
    }
    return;
  }
  if (wasStopped) {
    if (activeJobs.has(jobKey) || startingJobs.has(jobKey)) return;
    if (drainingForRestart) {
      persistJob(jobKey, null);
      return;
    }
    const next = getQueue(jobKey).shift();
    persistJob(jobKey, next || null);
    if (next) await runNextTask(next);
    return;
  }
  if (state.jobs[jobKey]?.active?.id !== task.id) return;
  const q = getQueue(jobKey);
  if (q.length > 0 && !wasStopped) {
    if (drainingForRestart) {
      persistJob(jobKey, null);
      return;
    }
    const next = q.shift();
    if (next.orchestra?.target === `new:${task.id}` && acc.convId) next.explicitConvId = acc.convId;
    if (parallelInTopic && acc.convId && next.explicitConvId == null) {
      next.explicitConvId = acc.convId;
      next.parallelInTopic = true;
      next.preserveMainConv = true;
    }
    persistJob(jobKey, next);
    await runNextTask(next);
    return;
  }
  const loop = state.loops[jobKey];
  if (loop && !task.loopRun && acc.convId) loop.convId = acc.convId;
  persistJob(jobKey, null);
  if (task.loopRun && loop?.revision === task.loopRevision) {
    if (exitCode !== 0 || (acc.status && acc.status !== 'SUCCESS') || !(acc.finalText || acc.streamed).trim()) {
      stopLoop(jobKey);
      await tgSend(chatId, threadId, t('⏸ The loop stopped after a failed pass. Check the agent\'s reply and run /loop <goal> again.')).catch(() => {});
      return;
    }
    loop.runCount++;
    loop.convId = acc.convId || loop.convId;
    loop.nextAt = Date.now() + 20000;
    saveState(state);
  }
  scheduleLoop(jobKey);
}

const CALLBACK_ACK_MS = 120;

// --- Handlers ---

// The reply language follows the sender's Telegram language_code (ORBIT_LANG forces one). The owner's language is
// also the default for background work that has no request (timers, reports, voice).
function inLanguage(from, fn) {
  const lang = localeFromTelegram(from?.language_code);
  if (from?.id === OWNER_ID && from.language_code) {
    setDefaultLocale(lang);
    if (state.ownerLocale !== lang) { state.ownerLocale = lang; saveState(state); }
  }
  return withLocale(lang, fn);
}

const VOICE_NAMES = { fish: 'Fish', 'fish-street': 'Fish street', dmitri: 'Dmitri', irina: 'Irina' };
function voiceSettingsPayload(chatId, threadId) {
  const current = listenVoice();
  const on = voiceReplyOn(chatId, threadId);
  const voices = Object.keys(VOICE_NAMES).filter(v => listenSvc?.available(v) && (v !== 'fish-street' || validFishVoiceId(ENV.FISH_STREET_VOICE_ID?.trim())));
  return {
    text: t('🔊 Voice\nVoice for "Listen" and voice replies: {voice}\nVoice reply in this chat: {state}\n\nWhen it is on, a voice message gets a voice message back (the text stays above it).', { voice: VOICE_NAMES[current], state: on ? t('on') : t('off') }),
    reply_markup: { inline_keyboard: [
      [{ text: on ? t('🎙 Voice reply: on') : t('🎙 Voice reply: off'), callback_data: 'vo:r' }],
      voices.length ? voices.map(v => ({ text: `${v === current ? '✅ ' : ''}${VOICE_NAMES[v]}`, callback_data: `vo:${v}` }))
        : [{ text: t('🎙 Set up voice'), callback_data: 'settings:voice' }],
    ] },
  };
}

async function handleCallback(cq) {
  if (cq.from?.id !== OWNER_ID) {
    console.error(`Blocked callback from unauthorized user: ${cq.from?.id}`);
    return;
  }
  const chatId = cq.message?.chat?.id;
  const threadId = getThreadId(cq.message);
  const isForumChat = Boolean(cq.message?.chat?.is_forum);
  const msgId = cq.message?.message_id;
  let data = cq.data || '';
  // Ack first: Telegram shows a spinner on the button until answerCallbackQuery. Plain navigation is
  // acked at once; handlers that answer with a toast text cancel the short timer and answer themselves.
  let acked = null;
  const ack = (text) => {
    if (!acked) acked = tg('answerCallbackQuery', text ? { callback_query_id: cq.id, text } : { callback_query_id: cq.id }).catch(() => {});
    return acked;
  };
  const ackTimer = ['menu', 'workspace', 'models', 'agents', 'projects', 'chats', 'status', 'inbox'].includes(data) ? (ack(), null)
    : setTimeout(() => ack(), CALLBACK_ACK_MS);
  const answer = (text = '') => { clearTimeout(ackTimer); return ack(text); };
  const ctx = getCtx(chatId, threadId);

  // The self-updating inbox message became another screen: stop editing it.
  if (data !== 'inbox' && !data.startsWith('ib:')) inbox.detach(chatId, msgId);

  if (data.startsWith('ch:') && channel) return channel.callback(cq, answer, threadId);
  if (data.startsWith('ct:') && content) return content.callback(cq, answer);
  if (data.startsWith('pr:')) return answer(await promptDesk.tap(cq));

  if (data.startsWith('pf:')) {
    const hit = proofs.tap(data, chatId);
    if (hit.kind === 'diff') {
      await answer();
      const shown = await proofs.diff(hit.item);
      if (shown.file) return tgSendDocument(chatId, threadId, shown.file.name, shown.file.text, shown.html.replace(/<[^>]+>/g, '')).catch(() => {});
      return tgSend(chatId, threadId, shown.html || shown.toast, { ...(shown.html ? { parse_mode: 'HTML' } : {}), reply_parameters: { message_id: msgId, allow_sending_without_reply: true } }).catch(() => {});
    }
    await answer(hit.toast);
    if (!hit.kind) return;
    const { item } = hit, others = (cq.message?.reply_markup?.inline_keyboard || []).filter((row) => !row.some((b) => b.callback_data?.startsWith('pf:')));
    const redraw = (m) => tg('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [...m.inline_keyboard, ...others] } }).catch(() => {});
    await redraw(hit.reply_markup);
    if (hit.kind === 'accepted') { inbox.handled({ jobKey: item.jobKey, convId: item.convId }); return; }
    // Exactly what a reply to the card would do; if the session can no longer be found, nothing is sent to another one.
    const route = resolveReplyTaskOpts({ message_id: msgId, reply_to_message: { message_id: msgId } }, ctx) || (ctx.convId === item.convId ? {} : null);
    const queued = route ? await enqueueTask(ctx, { prompt: hit.prompt, displayTitle: hit.title, isForumChat, replyToMsgId: msgId, ...route }) : { rejected: true };
    if (queued?.rejected) await redraw(proofs.release(item.id));
    return;
  }

  if (data.startsWith('cp:')) {
    const full = copyStore.get(data) || (cq.message?.text || cq.message?.caption || '').trim();
    if (!full) return answer(t('The text is outdated — copy it from the message itself'));
    await answer();
    if (full.length <= COPY_CODE_LIMIT) {
      await tgSend(chatId, threadId, `<pre>${escapeHtml(full)}</pre>`, { parse_mode: 'HTML' }).catch(() => {});
    } else {
      await tgSendDocument(chatId, threadId, 'reply.md', full, t('📋 Full reply text')).catch(() => {});
    }
    return;
  }

  if (data.startsWith('ls:')) {
    const full = copyStore.get(data) || (cq.message?.text || cq.message?.caption || '').trim();
    if (!full || !listenSvc) return answer(t('The text is outdated — copy it from the message itself'));
    await answer(t('🔊 Voicing…'));
    speakInto(chatId, threadId, full, msgId); // in the background: the tap is already answered
    return;
  }

  if (data.startsWith('vo:')) {
    await answer();
    if (data === 'vo:r') {
      state.voiceReply ||= {};
      const key = makeCtxKey(chatId, threadId);
      if (state.voiceReply[key]) delete state.voiceReply[key]; else state.voiceReply[key] = true;
      saveState(state);
    } else if (isListenVoice(data.slice(3)) && listenSvc?.available(data.slice(3))) {
      state.listenVoice = data.slice(3);
      saveState(state);
    }
    const p = voiceSettingsPayload(chatId, threadId);
    return tg('editMessageText', { chat_id: chatId, message_id: msgId, text: p.text, reply_markup: p.reply_markup }).catch(() => {});
  }

  const editOrSend = async (payload) => {
    await tg('editMessageText', {
      chat_id: chatId,
      message_id: msgId,
      text: payload.text,
      parse_mode: 'HTML',
      reply_markup: payload.reply_markup,
    }).catch(async (err) => {
      console.error(JSON.stringify({ event: 'callback.edit_failed', error: String(err?.message || err).slice(0, 200) }));
      await tgSend(chatId, threadId, payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup });
    });
  };

  if (WORKER_MODE && !ADMIN_MODE && (state.onboarding.step !== 'done' || data.startsWith('ob:'))) {
    if (chatId !== OWNER_ID || cq.message?.chat?.type !== 'private') return;
    if (state.onboarding.step === 'done') {
      await answer();
      return editOrSend(mainMenuPayload(ctx, false));
    }
    if (/^stopj:\d+$/.test(data)) {
      const job = getJobsInContext(chatId, threadId).find(j => j.jobId === Number(data.slice(6)));
      return answer(job && stopJob(job.jobKey, true) ? t('Stopping...') : t('The task has already finished'));
    }
    if (!data.startsWith('ob:')) return answer(t('Open /start to continue setup'));
    data = onboardingButtons.get(data) || '';
    if (state.onboarding.step === 'subscription' && (data === 'ob:paid' || data === 'ob:free')) {
      state.onboarding = { step: 'pick', paid: data === 'ob:paid' };
    } else if (data === 'ob:pick' && ['auth', 'token'].includes(state.onboarding.step)) {
      state.onboarding = { step: 'pick', paid: state.onboarding.paid };
    } else if (data.startsWith('ob:agent:') && state.onboarding.step === 'pick' &&
        ONBOARD_AGENTS.includes(data.slice('ob:agent:'.length))) {
      state.onboarding = { step: 'auth', paid: state.onboarding.paid, agentId: data.slice('ob:agent:'.length) };
    } else if (data === 'ob:agy' && state.onboarding.step === 'auth' && state.onboarding.agentId === 'agy') {
      const agent = registry.getExact('agy');
      if (!agent.resolvedBin || !fs.existsSync('/usr/bin/script')) {
        await answer(t('Antigravity or the script terminal is not installed on the server yet'));
        return;
      }
      if (authSession) { await answer(t('Sign-in is already running')); return; }
      state.onboarding.step = 'agy_launch';
      saveState(state);
      await answer(t('Starting Google sign-in'));
      await editOrSend(onboardingPayload());
      startAgyLogin(chatId, agent);
      return;
    } else if (data === 'ob:agy_verify' && ['agy_code', 'agy_wait'].includes(state.onboarding.step) &&
        state.onboarding.agentId === 'agy') {
      const agent = registry.getExact('agy');
      if (!(await agyLoggedIn(agent))) {
        await answer(t('Sign-in is not confirmed yet'));
        return;
      }
      stopOnboardingLogin();
      state.onboarding.step = 'auth';
      state.onboarding.authenticated = true;
    } else if (data === 'ob:device' && state.onboarding.step === 'auth' && state.onboarding.agentId === 'codex') {
      const agent = registry.getExact('codex');
      if (!agent.resolvedBin) {
        await answer(t('Codex is not installed on the server yet'));
        return;
      }
      if (authSession) { await answer(t('Sign-in is already running')); return; }
      state.onboarding.step = 'device';
      saveState(state);
      await answer(t('Starting sign-in'));
      await editOrSend(onboardingPayload());
      startCodexLogin(chatId, agent);
      return;
    } else if (data === 'ob:cancel' && ['device', 'agy_launch', 'agy_code', 'agy_wait'].includes(state.onboarding.step)) {
      stopOnboardingLogin();
      state.onboarding.step = 'auth';
    } else if (data === 'ob:token' && state.onboarding.step === 'auth' && ONBOARD_KEYS[state.onboarding.agentId]) {
      state.onboarding.step = 'token';
    } else if (data === 'ob:back' && state.onboarding.step === 'token') {
      state.onboarding.step = 'auth';
    } else if (data === 'ob:ready' && state.onboarding.step === 'auth') {
      const agent = registry.getExact(state.onboarding.agentId);
      if (!agent.resolvedBin) {
        await answer(t('The agent is not installed on the server yet'));
        await editOrSend(onboardingPayload());
        return;
      }
      if (agent.id === 'codex' && !(await codexLoggedIn(agent))) {
        await answer(t('Finish the Codex sign-in first'));
        await editOrSend(onboardingPayload());
        return;
      }
      if (agent.id === 'agy' && !(await agyLoggedIn(agent))) {
        await answer(t('Finish the Antigravity sign-in first'));
        await editOrSend(onboardingPayload());
        return;
      }
      if (agent.id === 'claude' && !isClaudeConfigured(agentEnv({}, 'claude'))) {
        return answer(t('Connect Claude Code first'));
      }
      if (agent.id === 'gemini' && !agentEnv({}, 'gemini').GEMINI_API_KEY) {
        return answer(t('Connect the Gemini API key first'));
      }
      state.currentAgent = agent.id;
      state.onboarding.step = 'done';
      saveState(state);
      await answer(t('Local check passed'));
      const menu = mainMenuPayload(getCtx(chatId, 0), false);
      await editOrSend({ text: t('The CLI was found, and a local sign-in or key is configured. Subscription and limits are not verified. {next} For private repositories, connect GitHub via /git.\n\n{text}', { next: listProjects().length ? t('Pick a project in /projects and write your first task.') : t('Next step: create your first project in /projects - tasks do not run without one.'), text: menu.text }),
        reply_markup: menu.reply_markup });
      return;
    } else {
      await answer();
      await editOrSend(onboardingPayload());
      return;
    }
    saveState(state);
    await answer();
    await editOrSend(onboardingPayload());
    return;
  }

  if (data === 'voice_private' && TMA_URL && orchestra.isLeader(ctx)) {
    await answer(t('Open a private chat with the bot'));
    return sendVoiceLaunch();
  }
  if (data.startsWith('qa:')) {
    const r = scheduleQuotaAutoResume(state, data.slice(3), ctx.chatId, ctx.threadId);
    if (r.error) return answer(r.error === 'nountil' ? t('The reset time is unknown') : t('Pause unavailable'));
    saveState(state);
    await answer(t('Auto-resume scheduled'));
    return tgSend(ctx.chatId, ctx.threadId, quotaAutoMessage(r.pause, QUOTA_TZ)).catch(() => null);
  }
  if (data.startsWith('qp:')) {
    return continueQuota(state, data.slice(3), ctx, isForumChat, saveState, enqueueTask, answer);
  }
  if (data.startsWith('lq:alt:')) {
    // Run a message that waits behind another agent's limit pause on Claude right now, as a separate session.
    const taskId = Number(data.slice(7));
    let jobKey = null, task = null;
    for (const k of limitHeld.keys()) {
      const hit = getQueue(k).find(x => x.id === taskId);
      if (hit && hit.chatId === ctx.chatId) { jobKey = k; task = hit; break; }
    }
    if (!task || !registry.getExact('claude')?.resolvedBin || !privacy.check({ project: task.projectKey, agent: 'claude' }).ok) {
      await answer(t('Already started or no longer waiting'));
      return;
    }
    const q = getQueue(jobKey);
    q.splice(q.indexOf(task), 1);
    persistJob(jobKey);
    await answer(t('Running on Claude'));
    const { id: _id, jobKey: _jk, agentId: _ag, queuedAt: _qa, ...rest } = task;
    await enqueueTask(ctx, {
      ...rest, agentIdOverride: 'claude', jobKeyOverride: `sess:${task.chatId}:${task.threadId ?? 0}:alt-${taskId}`,
      explicitConvId: null, parallelInTopic: true, preserveMainConv: true,
    });
    return;
  }
  if (data === 'lq:primary') { backToPrimary(); saveStateNow(); return answer(t('New work uses the ordinary account again')); }
  if (data === 'lq:spill') {
    const account = claudePool.reserveId();
    const until = claudePool.manual().tasks && account ? claudePool.exhaustedUntil(account) : 0;
    if (!until) return answer(t('Nothing waits for the reserve account'));
    claudePool.setManual({ spill: until });
    saveStateNow();
    recheckKept();
    return answer(t('Moving to the ordinary account'));
  }
  if (data.startsWith('lq:res:')) return runOnReserve(Number(data.slice(7)), answer);
  if (data === 'lq:now' || data === 'lq:drop') {
    if (data === 'lq:now') {
      const n = forceNow(state);
      saveStateNow();
      await answer(n ? t('Checking the limit and continuing') : t('Nothing is paused'));
      limitTick().catch(() => {});
    } else {
      const dropped = dropWaiting(state);
      for (const e of dropped) {
        reportDropped([limitHeld.get(e.jobKey), ...(queues.get(e.jobKey) || [])], 'stopped');
        limitHeld.delete(e.jobKey);
        queues.delete(e.jobKey);
        persistJob(e.jobKey, null);
      }
      saveStateNow();
      await answer(t('Dropped: {n}', { n: dropped.length }));
      scheduleLimitSummary(200);
    }
    return;
  }
  if (data.startsWith('orch:')) {
    // A vote may answer with its own toast ("already decided"); the short ack timer covers the rest.
    if (!/^orch:(?:yes|no|dg:all):/.test(data)) await answer();
    try { return await orchestra.callback(ctx, data, editOrSend, cq.from.id, msgId, answer); } finally { void answer(); }
  }

  if (data.startsWith('git:')) {
    if (!WORKER_MODE || cq.message?.chat?.type !== 'private' || chatId !== OWNER_ID) {
      await answer(t('Only available in a private chat'));
      return;
    }
    const gh = findBinary('gh', ENV.GH_BIN);
    if (data === 'git:cancel') {
      stopGitLogin();
      await answer(t('Sign-in cancelled'));
      await editOrSend(await githubPayload());
    } else if (data === 'git:login') {
      if (!gh) { await answer(t('GitHub CLI is not installed')); return; }
      if (gitAuthSession) { await answer(t('Sign-in is already in progress')); return; }
      await answer(t('Starting sign-in through GitHub CLI'));
      startGitLogin(chatId, gh);
      await editOrSend({ text: t('Starting GitHub CLI. The link and one-time code will arrive in a separate message. Confirm the sign-in only on the website issued by the CLI.'),
        reply_markup: { inline_keyboard: [[{ text: t('Cancel sign-in'), callback_data: 'git:cancel' }]] } });
    } else if (data === 'git:check') {
      await answer();
      await editOrSend(await githubPayload());
    } else await answer(t('Unknown action'));
    return;
  }

  if (data === 'codex_bridge') {
    codexBridgePromptedAt = 0;
    await answer();
    await editOrSend(codexBridgePayload());
    return;
  }
  if (data === 'codex_bridge_off') {
    state.codexBridgeEnabled = false;
    codexBridgePromptedAt = 0;
    saveState(state);
    await answer(t('Codex in Claude Code is off'));
    await editOrSend(codexBridgePayload());
    return;
  }
  if (data === 'codex_bridge_ask') {
    if (cq.message?.chat?.type !== 'private' || chatId !== OWNER_ID) {
      await answer(t('Confirm in a private chat with the bot'));
      return;
    }
    if (!isClaudeConfigured({ ...ENV, HOME })) {
      await answer(t('Set up Claude Code first'));
      await editOrSend(codexBridgePayload());
      return;
    }
    codexBridgePromptedAt = Date.now();
    await answer();
    await editOrSend({
      text: t('⚠️ <b>Confirm the experimental feature?</b>\n\nClaude Code will be able to pass tasks and project data to Codex. Enable it only if you agree to the data being passed to another provider.'),
      reply_markup: { inline_keyboard: [
        [{ text: t('I understand the risks - enable'), callback_data: 'codex_bridge_on' }],
        [{ text: t('Cancel'), callback_data: 'codex_bridge' }],
      ] },
    });
    return;
  }
  if (data === 'codex_bridge_on') {
    if (cq.message?.chat?.type !== 'private' || chatId !== OWNER_ID ||
        !codexBridgePromptedAt || Date.now() - codexBridgePromptedAt > 5 * 60 * 1000 ||
        !isClaudeConfigured({ ...ENV, HOME })) {
      await answer(t('The confirmation expired or Claude Code is not configured'));
      return;
    }
    codexBridgePromptedAt = 0;
    state.codexBridgeEnabled = true;
    saveState(state);
    await answer(t('Codex in Claude Code is on'));
    await editOrSend(codexBridgePayload());
    return;
  }

  if (data === 'menu') {
    delete state.pendingAction[ctx.key];
    saveState(state);
    await answer();
    await editOrSend(mainMenuPayload(ctx, isForumChat));
    return;
  }

  if (data === 'workspace') {
    await answer();
    await editOrSend(workspaceMenuPayload(ctx));
    return;
  }

  if (data.startsWith('ws:') || data.startsWith('wsbranch:')) {
    const base = getProjectDir(ctx.projectKey);
    const trees = worktreeList(base).slice(0, 20);
    const isBranch = data.startsWith('wsbranch:');
    const index = Number(data.slice(isBranch ? 9 : 3));
    const choices = isBranch
      ? localBranches(base).filter((name) => !trees.some((tree) => tree.branch === name)).slice(0, 20)
      : trees;
    if (!Number.isInteger(index) || index < 0 || index >= choices.length) { await answer(t('The list changed, open it again')); return; }
    try {
      const before = isBranch ? new Set(worktreeList(base).map((tree) => tree.dir)) : null;
      const dir = isBranch
        ? await openBranch(ctx, choices[index])
        : choices[index].dir;
      setCtxWorkdir(ctx, dir, isBranch && !before.has(dir));
      setCtxConv(ctx, null);
      await answer(t('Branch: {dir}', { dir: branchName(dir) }));
      await editOrSend(workspaceMenuPayload(getCtx(chatId, threadId)));
    } catch (err) {
      await answer(t('Could not select the branch'));
      await tgSend(chatId, threadId, `❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
    return;
  }

  if (data === 'ws_new') {
    state.pendingAction[ctx.key] = { type: 'new_worktree', projectKey: ctx.projectKey };
    saveState(state);
    await answer();
    await tgSend(chatId, threadId, t('🌿 Enter the name of the new branch, for example <code>feature/new-ui</code>. I will create a separate worktree from a fresh <code>origin/main</code>.'), {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [[{ text: t('❌ Cancel'), callback_data: 'cancel_pending' }]] },
    });
    return;
  }

  if (data === 'models' || /^models:\d+$/.test(data)) {
    await answer();
    await editOrSend(modelsMenuPayload(ctx, data === 'models' ? undefined : Number(data.slice(7))));
    return;
  }

  if (data.startsWith('setmodel:')) {
    const modelId = data.slice('setmodel:'.length);
    setCtxModel(ctx, ctx.agentId, modelId);
    await answer(modelId ? t('Model: {modelId}', { modelId }) : t('Default model'));
    await editOrSend(modelsMenuPayload(getCtx(chatId, threadId)));
    return;
  }

  if (data.startsWith('seteffort:')) {
    const level = data.slice('seteffort:'.length);
    setCtxEffort(ctx, ctx.agentId, level);
    await answer(level ? `Effort: ${level}` : t('Default effort'));
    await editOrSend(modelsMenuPayload(getCtx(chatId, threadId)));
    return;
  }

  if (data.startsWith('priv:')) {
    if (!TRUSTED_OWNER) return answer(t('The private contour is available to the administrator only.'));
    if (data === 'priv:menu') {
      await answer();
      await editOrSend(await privateUi.menu(ctx));
      return;
    }
    if (data === 'priv:use') {
      if (!registry.getExact('vast')?.resolvedBin) return answer(t('Vast is not set up on this server'));
      setCtxAgent(ctx, 'vast');
      await answer(t('Agent: {name}', { name: 'Vast' }));
      await editOrSend(mainMenuPayload(getCtx(chatId, threadId), isForumChat));
      return;
    }
    try {
      const result = await privateUi.act(ctx, data);
      await answer(result.toast);
      if (result.then === 'menu') await editOrSend(await privateUi.menu(getCtx(chatId, threadId)));
    } catch (error) {
      await answer(String(error.message).slice(0, 150));
    }
    return;
  }

  if (data.startsWith('settings:')) {
    try {
      const result = await secretInput.act({ chat: cq.message?.chat, from: cq.from, threadId }, data);
      await answer(result.toast || '');
      if (result.payload) await editOrSend(result.payload);
    } catch {
      await answer(t('Action failed'));
    }
    return;
  }

  if (data === 'agents') {
    await answer();
    await editOrSend(agentsMenuPayload(ctx));
    return;
  }

  if (data.startsWith('agent:')) {
    const id = data.slice('agent:'.length);
    const found = registry.getExact(id);
    if (!found || (id === 'vast' && !TRUSTED_OWNER)) { await answer(t('Agent not found')); return; }
    if (!found.resolvedBin) {
      await answer(t('Not installed yet'));
      await tgSend(
        chatId,
        threadId,
        t('⚪ <b>{name}</b> is not installed on the VPS yet.\n\nInstall:\n<pre>{installHint}</pre>\nAfter installing it turns 🟢 right away (no bot restart needed).', { name: escapeHtml(found.name), installHint: escapeHtml(found.installHint) }),
        {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: t('🔄 Check again'), callback_data: 'agents' }, { text: t('⬅️ Menu'), callback_data: 'menu' }]] },
        }
      );
      return;
    }
    setCtxAgent(ctx, found.id);
    await answer(t('Agent: {name}', { name: found.name }));
    await editOrSend(mainMenuPayload(getCtx(chatId, threadId), isForumChat));
    return;
  }

  if (data === 'projects') {
    await answer();
    await editOrSend(projectsMenuPayload(ctx));
    return;
  }

  if (data.startsWith('select:')) {
    const key = data.slice('select:'.length);
    if ((clientMode() || key !== '_root') && !listProjects().includes(key)) {
      await answer(t('Folder not found'));
      return;
    }
    setCtxProject(ctx, key);
    await answer(t('Project: {key}', { key: getProjectLabel(key) }));
    await editOrSend(mainMenuPayload(getCtx(chatId, threadId), isForumChat));
    return;
  }

  if (data === 'new_project') {
    state.pendingAction[ctx.key] = { type: 'new_project', isForumChat };
    saveState(state);
    await answer();
    await showProjectRepositories(chatId, threadId, ctx, editOrSend);
    return;
  }

  if (data === 'project_refresh' || data === 'project_empty' || data.startsWith('project_page:') || data.startsWith('project_repo:')) {
    const pending = state.pendingAction[ctx.key];
    const repeatedEmpty = data === 'project_empty' && pending?.type === 'new_project_empty';
    if (pending?.type !== 'new_project' && !repeatedEmpty) { await answer(t('Press "Create project" first')); return; }
    if (data === 'project_refresh') {
      await answer();
      await showProjectRepositories(chatId, threadId, ctx, editOrSend);
    } else if (data === 'project_empty') {
      pending.type = 'new_project_empty';
      saveState(state);
      await answer(repeatedEmpty ? t('Waiting for the folder name') : '');
      await editOrSend({ text: t('➕ Enter the folder name of the new project (Latin letters, digits, <code>-</code> or <code>_</code>):{note}', { note: isForumChat ? t('\n<i>I will create a topic for it automatically.</i>') : '' }),
        reply_markup: { inline_keyboard: [[{ text: t('❌ Cancel'), callback_data: 'cancel_pending' }]] } });
    } else if (data.startsWith('project_page:')) {
      const [nonce, rawPage] = data.slice('project_page:'.length).split(':');
      const page = Number(rawPage);
      if (nonce !== pending.nonce || !Number.isInteger(page) || page < 0 || page * 10 >= (pending.repositories?.length || 0)) { await answer(t('The list is outdated')); return; }
      await answer();
      await editOrSend(projectRepositoryPayload(pending, page));
    } else {
      const [nonce, rawIndex] = data.slice('project_repo:'.length).split(':');
      const index = Number(rawIndex);
      const repo = nonce === pending.nonce && Number.isInteger(index) && pending.repositories?.[index];
      if (!repo) { await answer(t('The list is outdated')); return; }
      const projectKey = repo.split('/')[1];
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$/.test(projectKey)) { await answer(t('The repository name does not fit as a folder name')); return; }
      const targetDir = path.join(PROJECTS_DIR, projectKey);
      if (fs.existsSync(targetDir)) {
        // The folder is already there: attach it instead of failing, as long as it is a checkout of the same repository.
        let origin = '';
        try { origin = (await safeGit(targetDir, ['remote', 'get-url', 'origin'], { timeout: 5000 })).trim(); } catch {}
        const same = origin && origin.toLowerCase().replace(/\.git$/, '').endsWith(repo.toLowerCase());
        if (!same) {
          await answer(t('The folder is taken by another project'));
          await tgSend(chatId, threadId, t('⚠️ The folder <code>{targetDir}</code> already exists and is not a clone of <code>{repo}</code>{origin}. Rename or delete it manually and try again.', { targetDir: escapeHtml(targetDir), repo: escapeHtml(repo), origin: origin ? ` (origin: <code>${escapeHtml(origin)}</code>)` : '' }), { parse_mode: 'HTML' });
          return;
        }
        await answer(t('The project already exists - connecting'));
        await finishNewProject(chatId, threadId, ctx, projectKey, pending, false, true);
        return;
      }
      const gh = findBinary('gh', ENV.GH_BIN);
      if (!gh || !(await githubStatus(gh))) { await answer(t('Connect GitHub again')); return; }
      pending.type = 'cloning_project';
      saveState(state);
      await answer(t('Cloning the repository'));
      try {
        await execFileAsync(gh, ['repo', 'clone', repo, targetDir], {
          cwd: PROJECTS_DIR, env: githubEnvironment(), timeout: 120000, maxBuffer: 1024 * 1024,
        });
        await finishNewProject(chatId, threadId, ctx, projectKey, pending, true);
      } catch (err) {
        pending.type = 'new_project';
        saveState(state);
        await tgSend(chatId, threadId, t('❌ Could not clone {repo}: {message}{note}', { repo: escapeHtml(repo), message: escapeHtml(err.message), note: fs.existsSync(targetDir) ? t('\nCheck the partially created folder manually before trying again.') : '' }), { parse_mode: 'HTML' });
      }
    }
    return;
  }

  if (data === 'new_topic') {
    if (!isForumChat && !ctx.isTopic) {
      await answer(t('Topics are available in a group with topics'));
      return;
    }
    state.pendingAction[ctx.key] = {
      type: 'new_topic',
      projectKey: ctx.projectKey,
      agentId: ctx.agentId,
      models: { ...ctx.models },
      efforts: { ...ctx.efforts },
      workdir: getCtxWorkdir(ctx),
    };
    saveState(state);
    await answer();
    await tgSend(
      chatId,
      threadId,
      t('➕ Enter a name for the new topic of project <b>{projectKey}</b> (for example, <code>project · feature</code>):', { projectKey: escapeHtml(getProjectLabel(ctx.projectKey)) }),
      { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: t('❌ Cancel'), callback_data: 'cancel_pending' }]] } }
    );
    return;
  }

  if (data === 'quick_topic') {
    if (!isForumChat && !ctx.isTopic) {
      await answer(t('Available in a group with topics'));
      return;
    }
    await answer(t('Creating a temporary topic...'));
    try {
      const title = nextParallelTopicTitle(chatId, ctx.projectKey);
      const created = await createProjectTopic(chatId, ctx.projectKey, title, {
        agentId: ctx.agentId,
        models: ctx.models,
        efforts: ctx.efforts,
        workdir: getCtxWorkdir(ctx),
        isTemp: true,
      });
      const rows = created.url ? [[{ text: t('➡️ Open "{name}"', { name: created.name }), url: created.url }]] : [];
      await tgSend(
        chatId,
        threadId,
        t('⚡ Temporary topic <b>{name}</b> created for <code>{projectKey}</code>.\nGo there and write your task - then delete it with 1 tap (the history stays in /chats).', { name: escapeHtml(created.name), projectKey: escapeHtml(getProjectLabel(ctx.projectKey)) }),
        { parse_mode: 'HTML', ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}) }
      );
    } catch (err) {
      await tgSend(chatId, threadId, t('❌ Could not create the topic: {message}', { message: escapeHtml(err.message) }), { parse_mode: 'HTML' });
    }
    return;
  }

  if (data === 'topic_close') {
    if (!ctx.isTopic) { await answer(t('Only available inside a topic')); return; }
    try {
      await tg('closeForumTopic', { chat_id: chatId, message_thread_id: threadId });
      if (state.orchestra.chatId === chatId && state.orchestra.threadId === threadId) orchestra.disable();
      ctx.raw.closed = true;
      clearQueuedTasksInContext(chatId, threadId);
      saveState(state);
      await reportWorktreeCleanup(chatId, cleanupOwnedWorktrees(ctx.key));
      await answer(t('Topic closed'));
      await tgSend(chatId, threadId, t('🔒 Topic closed. You can reopen it or delete it (the chat history stays in /chats).'), {
        reply_markup: {
          inline_keyboard: [[
            { text: t('🔓 Open'), callback_data: 'topic_reopen' },
            { text: t('🗑 Delete topic'), callback_data: 'topic_del_ask' },
          ]],
        },
      }).catch(() => {});
    } catch (err) {
      await answer(t('Could not close'));
      await tgSend(chatId, threadId, t('❌ Could not close the topic: {message}', { message: escapeHtml(err.message) }), { parse_mode: 'HTML' }).catch(() => {});
    }
    return;
  }

  if (data === 'topic_reopen') {
    if (!ctx.isTopic) { await answer(t('Only available inside a topic')); return; }
    try {
      await tg('reopenForumTopic', { chat_id: chatId, message_thread_id: threadId });
      ctx.raw.closed = false;
      saveState(state);
      await answer(t('Topic opened'));
      await editOrSend(mainMenuPayload(getCtx(chatId, threadId), isForumChat));
    } catch (err) {
      await answer(t('Could not open'));
      await tgSend(chatId, threadId, t('❌ Could not open the topic: {message}', { message: escapeHtml(err.message) }), { parse_mode: 'HTML' }).catch(() => {});
    }
    return;
  }

  if (data === 'topic_del_ask') {
    if (!ctx.isTopic) { await answer(t('Only available inside a topic')); return; }
    await answer();
    const label = getProjectLabel(ctx.projectKey);
    const kind = ctx.isTemp ? t('temporary topic') : t('main topic of project <b>{label}</b>', { label: escapeHtml(label) });
    await tgSend(
      chatId,
      threadId,
      t('🗑 Delete this {kind}?\n<i>The conversation history with the agent is kept and stays available in /chats and /history.</i>', { kind }),
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[
            { text: t('🗑 Yes, delete the topic'), callback_data: 'topic_del_yes' },
            { text: t('❌ Cancel'), callback_data: 'topic_del_no' },
          ]],
        },
      }
    );
    return;
  }

  if (data === 'topic_del_no') {
    await answer(t('Cancelled'));
    await tg('deleteMessage', { chat_id: chatId, message_id: msgId }).catch(() => {});
    return;
  }

  if (data === 'topic_del_yes') {
    if (!ctx.isTopic) { await answer(t('Only available inside a topic')); return; }
    await answer(t('Deleting the topic...'));
    stopJobsInContext(chatId, threadId);
    try {
      await tg('deleteForumTopic', { chat_id: chatId, message_thread_id: threadId });
      stopJobsInContext(chatId, threadId);
      if (ctx.raw.ownedWorktrees?.length) {
        (state.pendingWorktreeCleanup ||= {})[ctx.key] = ctx.raw.ownedWorktrees;
      }
      if (state.orchestra.chatId === chatId && state.orchestra.threadId === threadId) orchestra.disable();
      delete state.contexts[ctx.key];
      delete state.pendingAction[ctx.key];
      saveState(state);
      await reportWorktreeCleanup(chatId, cleanupOwnedWorktrees(ctx.key));
    } catch (err) {
      await tgSend(
        chatId,
        threadId,
        t('❌ Telegram did not allow deleting the topic: {message}\n<i>Check that the bot has the "Delete messages" / "Manage topics" right. You can simply close the topic:</i>', { message: escapeHtml(err.message) }),
        {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: t('🔒 Close topic'), callback_data: 'topic_close' }]] },
        }
      ).catch(() => {});
    }
    return;
  }

  if (data === 'stop_and_new') {
    const jk = getJobKey(ctx);
    const running = activeJobs.get(jk);
    if (running) running.resetConvOnExit = true;
    const stopped = stopJob(jk, true);
    setCtxConv(ctx, null);
    await answer(stopped ? t('Stopping and starting a new chat') : t('New chat ready'));
    const agent = registry.get(ctx.agentId);
    await tgSend(
      chatId,
      threadId,
      stopped
        ? t('⏹ Stopping the current task and resetting the chat in <code>{projectKey}</code> · <code>{shortName}</code>.\nIn a couple of seconds, send a new task!', { projectKey: escapeHtml(getProjectLabel(ctx.projectKey)), shortName: escapeHtml(agent.shortName) })
        : t('🆕 New chat started in <code>{projectKey}</code> · <code>{shortName}</code>. Send a task!', { projectKey: escapeHtml(getProjectLabel(ctx.projectKey)), shortName: escapeHtml(agent.shortName) }),
      { parse_mode: 'HTML' }
    );
    return;
  }

  if (data === 'sync_topics') {
    await answer(t('Checking topics...'));
    await previewProjectTopics(chatId, threadId);
    return;
  }
  if (data === 'sync_topics_no') {
    await answer(t('Cancelled'));
    await tg('deleteMessage', { chat_id: chatId, message_id: msgId }).catch(() => {});
    return;
  }
  if (data === 'sync_topics_go') {
    await answer(t('Creating topics...'));
    await tg('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    await syncProjectTopics(chatId, threadId);
    return;
  }

  if (data === 'cancel_pending') {
    delete state.pendingAction[ctx.key];
    saveState(state);
    await answer(t('Cancelled'));
    await editOrSend(mainMenuPayload(ctx, isForumChat));
    return;
  }

  if (data === 'new_chat') {
    const jk = getJobKey(ctx);
    if (activeJobs.has(jk)) {
      await answer(t('A task is still running in this chat'));
      const label = getProjectLabel(ctx.projectKey);
      const canFork = isForumChat || ctx.isTopic;
      const rows = canFork
        ? [
          [{ text: t('⚡ Create temporary topic'), callback_data: 'quick_topic' }],
          [{ text: t('✏️ Topic with a custom name'), callback_data: 'new_topic' }],
          [{ text: t('⏹ Stop the current one and start here'), callback_data: 'stop_and_new' }],
        ]
        : [[{ text: t('⏹ Stop the current one and start here'), callback_data: 'stop_and_new' }]];
      await tgSend(
        chatId,
        threadId,
        canFork
          ? t('⏳ The agent is still busy in this topic.\n\nA quick parallel task can be started right here with <code>/bg task</code>, and for a large branch you can open a temporary topic:')
          : t('⏳ A task is still running in project <b>{label}</b>.\nFor a quick parallel task send <code>/bg task</code> or stop the current one:', { label: escapeHtml(label) }),
        { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } }
      );
      return;
    }
    setCtxConv(ctx, null);
    await answer(t('New chat ready'));
    await editOrSend(mainMenuPayload(getCtx(chatId, threadId), isForumChat));
    return;
  }

  if (data === 'chats') {
    await answer();
    await editOrSend(chatsMenuPayload(ctx));
    return;
  }

  if (data.startsWith('conv:')) {
    const convId = data.slice('conv:'.length);
    setCtxConv(ctx, convId);
    await answer(t('Chat switched'));
    await editOrSend(historyPayload(getCtx(chatId, threadId), 0));
    return;
  }

  if (data.startsWith('pinconv:')) {
    const convId = data.slice('pinconv:'.length);
    setCtxConv(ctx, convId);
    await answer(t('📌 Chat #{id} is now the primary one here', { id: convId.slice(0, 6) }));
    return;
  }

  if (data.startsWith('hist_edge:')) {
    await answer(data === 'hist_edge:old' ? t('This is the start of the history') : t('This is the end of the history'));
    return;
  }

  if (data.startsWith('histc:')) {
    const rest = data.slice('histc:'.length);
    const lastColon = rest.lastIndexOf(':');
    const convId = lastColon !== -1 ? rest.slice(0, lastColon) : rest;
    const page = lastColon !== -1 ? (Number(rest.slice(lastColon + 1)) || 0) : 0;
    await answer();
    const p = historyPayload(ctx, page, convId);
    if ((cq.message?.text || '').startsWith(t('📖 History'))) {
      await editOrSend(p);
    } else {
      await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    }
    return;
  }

  if (data.startsWith('hf:')) {
    const convId = data.slice('hf:'.length);
    if (!convId) { await answer(t('Chat not found')); return; }
    await answer(t('Preparing .md...'));
    const entries = loadTranscript(convId, DATA_DIR, true);
    if (!entries.length) {
      await tgSend(chatId, threadId, t('The history is empty.'));
      return;
    }
    const agent = registry.get(ctx.agentId);
    const md = renderHistoryMarkdown(entries, {
      projectLabel: getProjectLabel(ctx.projectKey),
      agentName: agent.name,
      convId,
    });
    const fname = `history-${getProjectLabel(ctx.projectKey).replace(/[^a-zA-Z0-9_-]/g, '_')}-${convId.slice(0, 8)}.md`;
    await tgSendDocument(chatId, threadId, fname, md, t('📖 Full history ({length} msgs)', { length: entries.length })).catch(() => {});
    return;
  }

  if (data.startsWith('hist:')) {
    const page = Number(data.slice('hist:'.length)) || 0;
    await answer();
    const payload = historyPayload(ctx, page);
    if ((cq.message?.text || '').startsWith(t('📖 History')) || (cq.message?.text || '').startsWith('🤖 VPS Coding Agents')) {
      await editOrSend(payload);
    } else {
      await tgSend(chatId, threadId, payload.text, { parse_mode: 'HTML', reply_markup: payload.reply_markup });
    }
    return;
  }

  if (data === 'histfile') {
    if (!ctx.convId) { await answer(t('The chat has not started yet')); return; }
    await answer(t('Preparing .md...'));
    const entries = loadTranscript(ctx.convId, DATA_DIR, true);
    if (!entries.length) {
      await tgSend(chatId, threadId, t('The history is empty.'));
      return;
    }
    const agent = registry.get(ctx.agentId);
    const md = renderHistoryMarkdown(entries, {
      projectLabel: getProjectLabel(ctx.projectKey),
      agentName: agent.name,
      convId: ctx.convId,
    });
    const fname = `history-${getProjectLabel(ctx.projectKey).replace(/[^a-zA-Z0-9_-]/g, '_')}-${ctx.convId.slice(0, 8)}.md`;
    await tgSendDocument(chatId, threadId, fname, md, t('📖 Full history ({length} msgs)', { length: entries.length })).catch(() => {});
    return;
  }

  if (data === 'diff') {
    await answer();
    await editOrSend(await diffPayload(ctx));
    return;
  }

  if (data === 'diff_file') {
    await answer(t('Sending diff...'));
    const info = await getDiffSummary(getProjectDir(ctx.projectKey));
    if (info.isRepo && info.fullDiff.trim()) {
      await tgSendDocument(chatId, threadId, `${getProjectLabel(ctx.projectKey)}.diff`, info.fullDiff, `git diff (${getProjectLabel(ctx.projectKey)})`).catch(() => {});
    }
    return;
  }

  if (data === 'usage') {
    await answer();
    await editOrSend({ text: await subscriptionUsageText(), reply_markup: usageButtons() });
    return;
  }

  if (data.startsWith('subprio:')) {
    const id = data.slice('subprio:'.length) || null;
    if (!claudePool.multi || !claudePool.prefer(id)) { await answer(t('This account is no longer configured')); return; }
    await answer(id ? t('New Claude sessions go to {id} first', { id }) : t('New Claude sessions are balanced by load'));
    await editOrSend({ text: await subscriptionUsageText(), reply_markup: usageButtons() });
    return;
  }

  if (data === 'usage_week') {
    await answer();
    await editOrSend({ text: await weekUsageText(), reply_markup: weekButtons() });
    return;
  }

  if (data === 'usage_chat') {
    await answer();
    await editOrSend({
      text: usageText(ctx),
      reply_markup: { inline_keyboard: [[{ text: t('🔄 Refresh'), callback_data: 'usage_chat' }, { text: t('📊 Subscription'), callback_data: 'usage' }], [{ text: t('⬅️ Menu'), callback_data: 'menu' }]] },
    });
    return;
  }

  if (data === 'toggle_notify') {
    state.tmuxNotify = state.tmuxNotify === false;
    saveState(state);
    await answer(state.tmuxNotify ? t('tmux pushes enabled') : t('tmux pushes disabled'));
    await editOrSend(mainMenuPayload(ctx, isForumChat));
    return;
  }

  if (data === 'inbox' || data === 'ib:clear') {
    if (data === 'ib:clear') { await answer(t('Marked as read: {n}', { n: inbox.clear(chatId) })); }
    else await answer();
    const p = inbox.render(chatId);
    // "Refresh" with nothing new: Telegram refuses an identical edit, and that is fine (never a second copy of the screen).
    await tg('editMessageText', { chat_id: chatId, message_id: msgId, text: p.text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: p.reply_markup }).catch(() => {});
    inbox.attach(chatId, msgId, p);
    return;
  }
  if (data === 'ib:ap') {
    const sent = orchestra.enabled() ? await orchestra.digest.sendDigest('manual', { chatId, threadId }) : null;
    return answer(sent ? '' : t('🔐 No pending approvals.'));
  }
  if (/^ib:[ox]:\d{1,15}$/.test(data)) {
    const item = inbox.get(Number(data.slice(5)));
    if (!item || (chatId !== OWNER_ID && item.chatId !== chatId)) return answer(t('Already handled'));
    if (data.startsWith('ib:x:')) {
      inbox.done(item.id);
      await answer(t('✓ Done'));
      return tg('editMessageReplyMarkup', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    }
    await answer();
    const card = inbox.card(item, chatId);
    const sent = await tgSend(chatId, threadId, card.text, { parse_mode: 'HTML', disable_web_page_preview: true,
      ...(card.here && item.messageId ? { reply_parameters: { message_id: item.messageId, allow_sending_without_reply: true } } : {}),
      ...(card.reply_markup ? { reply_markup: card.reply_markup } : {}) }).catch(() => null);
    // A reply to this card continues that very session, but only from its own chat: elsewhere it would fork the topic's queue.
    if (sent?.message_id && card.here && (item.threadId || 0) === (threadId || 0) && item.convId) {
      recordMsgRoutes(chatId, [sent.message_id], item.convId, item.projectKey, item.agentId, item.workdir, item.jobKey);
    }
    if (sent && item.kind === 'result') inbox.done(item.id);
    return;
  }

  if (data === 'status') {
    await answer();
    await editOrSend(await statusPayload(ctx));
    return;
  }

  if (data.startsWith('par:')) {
    if (drainingForRestart) return answer(DRAIN_NOTICE);
    const id = Number(data.slice('par:'.length));
    const found = findQueuedTaskById(id);
    if (!found) { await answer(t('The task is already running or cancelled')); return; }
    const task = found.q.splice(found.idx, 1)[0];
    persistJob(found.jobKey);
    answer(t('Starting in parallel here...'));
    tg('editMessageText', {
      chat_id: chatId,
      message_id: msgId,
      text: t('🔀 Started in parallel in this chat (separate session).\nTo continue it later, just Reply to its answer.'),
    }).catch(() => {});
    const parallelTask = {
      ...task,
      jobKey: `par:${task.chatId}:${task.threadId}:${task.id}`,
      explicitConvId: null,
      parallelInTopic: true,
      preserveMainConv: true,
      replyToMsgId: task.userMsgId || task.replyToMsgId || null,
    };
    runNextTask(parallelTask).catch((err) => console.error('parallel runNextTask error:', err));
    return;
  }

  if (data.startsWith('fork:')) {
    if (drainingForRestart) return answer(DRAIN_NOTICE);
    const id = Number(data.slice('fork:'.length));
    const found = findQueuedTaskById(id);
    if (!found) { await answer(t('The task is already running or cancelled')); return; }
    const room = diskRoom();
    if (!room.ok && worktreeList(getProjectDir(found.task.projectKey)).length) {
      void collectWorktrees();
      await answer(t('{reason} The task stays in the queue of this chat.', { reason: diskLowText(room) }));
      return;
    }
    const task = found.q.splice(found.idx, 1)[0];
    persistJob(found.jobKey);
    await answer(t('Creating a temporary topic and starting...'));
    try {
      const title = nextParallelTopicTitle(chatId, task.projectKey, task.displayTitle || task.prompt);
      const created = await createProjectTopic(chatId, task.projectKey, title, {
        agentId: task.agentId,
        models: ctx.models,
        efforts: ctx.efforts,
        workdir: task.workdir,
        isTemp: true,
        silent: true,
      });
      const newCtx = getCtx(chatId, created.threadId);
      const agent = registry.get(newCtx.agentId);
      const preview = (task.displayTitle || task.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 300);
      await tgSend(
        chatId,
        created.threadId,
        t('⚡ <b>Temporary topic</b> · <code>{projectKey}</code> · <code>{shortName}</code>\n\n💬 <i>{preview}</i>', { projectKey: escapeHtml(getProjectLabel(newCtx.projectKey)), shortName: escapeHtml(agent.shortName), preview: escapeHtml(preview) }),
        { parse_mode: 'HTML' }
      ).catch(() => {});

      const linkRows = created.url ? [[{ text: t('➡️ Open "{name}"', { name: created.name }), url: created.url }]] : [];
      await tg('editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: t('⚡ Moved to temporary topic <b>{name}</b>.', { name: escapeHtml(created.name) }),
        parse_mode: 'HTML',
        ...(linkRows.length ? { reply_markup: { inline_keyboard: linkRows } } : {}),
      }).catch(() => {});

      await enqueueTask(newCtx, {
        prompt: task.prompt,
        displayTitle: task.displayTitle,
        audioPath: task.audioPath,
        telegramVoice: task.telegramVoice,
        voiceSenderId: task.voiceSenderId,
        imagePath: task.imagePath,
        caption: task.caption,
        isForumChat: true,
      });
    } catch (err) {
      found.q.splice(found.idx, 0, task);
      persistJob(found.jobKey);
      await tgSend(chatId, threadId, t('❌ Could not create a temporary topic: {message}', { message: escapeHtml(err.message) }), { parse_mode: 'HTML' }).catch(() => {});
    }
    return;
  }

  if (data.startsWith('steer:')) {
    if (drainingForRestart) return answer(DRAIN_NOTICE);
    const id = Number(data.slice('steer:'.length));
    const found = findQueuedTaskById(id);
    if (!found) { await answer(t('The task is already running or cancelled')); return; }
    const active = activeJobs.get(found.jobKey);
    if ((!active && !startingJobs.has(found.jobKey)) || active?.stopped || active?.steered || active?.finishing) {
      return answer(t('The message stays queued.'));
    }
    answer(); // Start acknowledgement before persistence, preflight or signalling the agent.
    const outcome = triggerSteer(found.jobKey, found.task);
    if (outcome) {
      await tg('editMessageText', {
        chat_id: chatId,
        message_id: msgId,
        text: outcome === 'injected'
          ? t('💬 Passed this instruction to the active session - background agents keep working.')
          : t('⚡ Interrupting the current step and sending this instruction to the same chat...'),
      }).catch(() => {});
    }
    return;
  }

  if (data.startsWith('unqueue:')) {
    const id = Number(data.slice('unqueue:'.length));
    const found = findQueuedTaskById(id);
    if (found) {
      found.q.splice(found.idx, 1);
      cancelTelegramVoice(found.task);
      reportDropped([found.task], 'unqueued');
      persistJob(found.jobKey);
      await answer(t('Removed from the queue'));
      await tg('editMessageText', { chat_id: chatId, message_id: msgId, text: t('❌ Message cancelled.') }).catch(() => {});
    } else {
      await answer(t('Already running'));
    }
    return;
  }

  if (data.startsWith('stopj:')) {
    const jid = Number(data.slice('stopj:'.length));
    const job = findJobById(jid);
    const stopped = job ? stopJob(job.jobKey, true) : false;
    await answer(stopped ? t('Stopping...') : t('The task has already finished'));
    return;
  }

  if (data === 'stopall') {
    const n = stopAllJobs();
    await answer(n ? t('Stopping ({n})...', { n }) : t('No active tasks'));
    return;
  }

  await answer();
}

function richTextPlain(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(richTextPlain).join('');
  if (!value || typeof value !== 'object') return '';
  if (value.type === 'custom_emoji') return value.alternative_text || '';
  if (value.type === 'mathematical_expression') return value.expression || '';
  return richTextPlain(value.text);
}

function richBlocksPlain(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks.map((block) => {
    if (!block || typeof block !== 'object') return '';
    if (['paragraph', 'heading', 'pre', 'footer', 'pullquote'].includes(block.type)) return richTextPlain(block.text);
    if (block.type === 'mathematical_expression') return block.expression || '';
    if (['blockquote', 'block_quotation', 'expandable_blockquote', 'expandable_block_quotation', 'details'].includes(block.type)) {
      return [richTextPlain(block.summary), richBlocksPlain(block.blocks)].filter(Boolean).join('\n');
    }
    if (block.type === 'list') return (block.items || []).map((item) => richBlocksPlain(item.blocks)).filter(Boolean).join('\n');
    if (block.type === 'table') return (block.cells || []).map((row) => row.map((cell) => richTextPlain(cell.text)).join(' | ')).join('\n');
    return '';
  }).filter(Boolean).join('\n\n');
}

let transcribeAudioFile = async () => null; // wired once the STT client exists (below)
const batches = new Map(); // ctx.key -> { msgs, timer, manual, replyOpts, isForumChat, chatId, threadId }
const flushing = new Set(); // batches on their way to the queue: a restart waits for them
const isForeign = (m) => Boolean(isForwarded(m) || m.via_bot);
// A voice note is not an attachment: it is the owner speaking and goes its own way at once.
const isAttachment = (m) => Boolean(m.photo?.length || m.document || m.audio || telegramVideo(m));

// May the audio of this batch go to cloud speech services? The same rule as for a direct voice message, applied to the
// route the batch will really take (reply target, orchestrator topic).
function batchVoiceAllowed(ctx, replyOpts) {
  try {
    const route = orchestra.prepare(ctx, { prompt: '', ...replyOpts });
    const project = route.projectKeyOverride || ctx.projectKey;
    const agent = route.agentIdOverride || ctx.agentId;
    return !privacy.isPrivateAgent(agent) && privacy.check({ project, agent }).ok;
  } catch { return false; }
}

async function describeBatchMessage(m, voiceAllowed) {
  let untranscribed = false;
  const forwarded = isForwarded(m);
  const words = [], files = [], photoPaths = [], failed = [];
  let spoken = ''; // the transcript of the owner's own voice note, never of a forwarded one
  const body = (m.text || m.caption || '').trim();
  if (body) words.push(body);
  const grab = async (fileId, ext, label, name = '') => {
    try {
      const file = await downloadTelegramFile(fileId, ext, name);
      files.push(`[${label}: ${file}]`);
      return file;
    } catch (err) {
      files.push(t('[{label}: download failed - {message}]', { label, message: err.message }));
      failed.push(`${label} (${err.message})`);
      return null;
    }
  };
  if (Array.isArray(m.photo) && m.photo.length) {
    const photo = await grab(m.photo.at(-1).file_id, '.jpg', t('photo'));
    if (photo) photoPaths.push(photo);
  }
  if (m.document) await grab(m.document.file_id, path.extname(m.document.file_name || '') || '.bin', t('file {name}', { name: m.document.file_name || '' }).trim(), m.document.file_name || '');
  // Forwarded voice/audio goes through the same STT pipeline as direct voice: the orchestrator gets
  // text; the raw file path is only a fallback when nothing could transcribe it.
  const grabAudio = async (media, ext, kind) => {
    const parts = media === m.voice ? words : files; // a recording he attached is not his request
    let file;
    try { file = await downloadTelegramFile(media.file_id, ext); }
    catch (err) { parts.push(t('[{kind}: download failed - {error}]', { kind, error: err.message })); failed.push(`${kind} (${err.message})`); return; }
    const transcript = await transcribeAudioFile(file, { allowed: voiceAllowed });
    if (!voiceAllowed()) { parts.push(t('[{kind}, not transcribed: speech recognition is off for private work. File: {file}]', { kind, file })); return; }
    if (!transcript) untranscribed = true;
    if (media === m.voice && !forwarded && !m.via_bot) spoken = transcript || '';
    parts.push(transcript ? t('[{kind}, transcript: {transcript}]', { kind, transcript }) : t('[{kind}, could not transcribe, listen to it: {file}]', { kind, file }));
  };
  if (m.voice) await grabAudio(m.voice, '.ogg', t('voice message'));
  if (m.audio) await grabAudio(m.audio, path.extname(m.audio.file_name || '') || '.mp3', t('audio'));
  const video = telegramVideo(m);
  if (video && !m.document) { // a GIF animation also carries `document`, already grabbed above
    if (video.media.file_size > TELEGRAM_BOT_DOWNLOAD_LIMIT) {
      const tooBig = t('[video: {mb} MB, over the 20 MB bot download limit - ask for a cloud link]', { mb: fileSizeMb(video.media.file_size) });
      files.push(tooBig);
      failed.push(tooBig.slice(1, -1));
    } else await grab(video.media.file_id, video.ext, t('video'), video.media.file_name || '');
  }
  const other = ['sticker', 'location', 'contact', 'poll'].find((k) => m[k]);
  if (other && !words.length && !files.length) words.push(t('[attachment: {other}]', { other }));
  return { untranscribed, forwarded, spoken, photoPaths, failed, sender: forwarded ? forwardSender(m) : '',
    ...(forwarded ? { text: [...words, ...files].join('\n') } : { text: words.join('\n'), attached: files.join('\n') }) };
}

function flushBatch(key) {
  const b = batches.get(key);
  if (!b) return Promise.resolve();
  clearTimeout(b.timer);
  batches.delete(key);
  const run = sendBatch(b).catch((err) => console.error('Batch failed:', err)).finally(() => flushing.delete(run));
  flushing.add(run);
  return run;
}

async function sendBatch(b) {
  const msgs = [...b.msgs].sort((x, y) => x.message_id - y.message_id);
  if (b.hold) { // no file followed: ordinary messages, each a request of its own
    for (const m of msgs) await sendOwnText(getCtx(b.chatId, b.threadId), m, b.isForumChat);
    return;
  }
  if (!b.manual && msgs.length === 1 && !isForeign(msgs[0])) { // one file alone reads as before
    if (!b.voiceSealed) return sendOwnFile(getCtx(b.chatId, b.threadId), msgs[0], b);
    // It came to a private project: refused even if the owner has switched to another one since.
    await tgSend(b.chatId, b.threadId, t('🔒 Voice is off for private work: speech recognition and synthesis use cloud services. Send the request as text.')).catch(() => {});
    return;
  }
  try {
    // Taken before the audio is touched: the batch goes where its privacy was checked, even if the owner switches meanwhile.
    const ctx = getCtx(b.chatId, b.threadId);
    const voiceAllowed = () => !b.voiceSealed && batchVoiceAllowed(ctx, b.replyOpts);
    const hasAudio = msgs.some((m) => m.voice || m.audio);
    const items = [];
    items.push(...await Promise.all(msgs.map((m) => describeBatchMessage(m, voiceAllowed))));
    const parallel = msgs.find((m) => !isForeign(m) && PARALLEL_CAPTION.test(m.caption || ''));
    if (parallel) { const item = items[msgs.indexOf(parallel)]; item.text = item.text.replace(PARALLEL_CAPTION, '').trim(); }
    const { prompt, count, instruction } = buildBatchPrompt(items);
    if (count === 0 && !instruction) return;
    const foreign = msgs.some(isForeign);
    const failed = items.flatMap((i) => i.failed);
    const nothingLeft = failed.length >= count && !instruction && !foreign;
    if (failed.length) {
      const list = failed.join('; ');
      void tgSend(b.chatId, b.threadId, nothingLeft ? t('❌ Could not download the files: {list}', { list })
        : t('⚠️ Could not download: {list}. Everything else went to the agent as one request.', { list })).catch(() => {});
    }
    if (nothingLeft) return;
    const images = items.flatMap((i) => i.photoPaths);
    const sealedAudio = hasAudio && !voiceAllowed();
    if (sealedAudio) await tgSend(b.chatId, b.threadId, t('🔒 Voice is off for private work: speech recognition and synthesis use cloud services. Send the request as text.')).catch(() => {});
    const deaf = !sealedAudio && items.some((i) => i.untranscribed) && !voiceKeys.get('STT_API_KEY') && !registry.get(b.replyOpts?.agentIdOverride || ctx.agentId)?.supportsAudio;
    if (deaf) await sendVoiceSetupNotice(b.chatId, b.threadId, { batch: true });
    await enqueueTask(ctx, {
      prompt,
      ...(images.length ? { imagePath: images.length === 1 ? images[0] : images } : {}),
      displayTitle: t('📨 Batch ×{count}{instruction}', { count, instruction: instruction ? `: ${instruction}` : '' }).slice(0, 120),
      isForumChat: b.isForumChat,
      userMsgId: msgs.at(-1).message_id,
      ...(foreign ? { foreign: true } : {}), // not only the owner's own words
      // What he wrote or said himself among the forwarded ones.
      ownerWords: msgs.flatMap((m, i) => isForeign(m) ? [] : [
        ...(ownerSays(m, ctx).ownerWords || []),
        ownerWord(m.message_id, items[i].spoken, 'voice', { at: saidAt(m) })]).filter(Boolean),
      ...(hasAudio && !sealedAudio ? { hasVoice: true } : {}),
      ...(parallel ? parallelOpts(ctx, parallel) : b.replyOpts),
    });
  } catch (err) {
    await tgSend(b.chatId, b.threadId, t('❌ Could not assemble the batch: {message}', { message: err.message }));
  }
}

function addToBatch(ctx, msg, { isForumChat, replyOpts, manual = false }) {
  let b = batches.get(ctx.key);
  const target = replyOpts?.jobKeyOverride;
  if (b && !b.manual && target) {
    if (!b.replyOpts?.jobKeyOverride) b.replyOpts = replyOpts; // the comment names the session, the files do not
    else if (b.replyOpts.jobKeyOverride !== target) { flushBatch(ctx.key); b = null; } // answers to two sessions
  }
  if (!b) {
    b = { msgs: [], timer: null, manual, replyOpts, isForumChat, chatId: ctx.chatId, threadId: ctx.threadId };
    batches.set(ctx.key, b);
  }
  b.msgs.push(msg);
  // Audio that arrived in a private context stays sealed even if the owner switches projects before the batch is sent.
  if ((msg.voice || msg.audio) && !batchVoiceAllowed(ctx, b.replyOpts)) b.voiceSealed = true;
  clearTimeout(b.timer);
  if (b.manual) return b;
  b.hold = b.msgs.every((m) => !isForeign(m) && !isAttachment(m) && !m.voice);
  if (b.msgs.length >= BATCH_MAX_MESSAGES) flushBatch(ctx.key);
  else b.timer = setTimeout(() => flushBatch(ctx.key), b.hold ? TEXT_HOLD_MS : isForeign(msg) ? BATCH_IDLE_MS : FILES_IDLE_MS);
  return b;
}

// The owner moved on (a command, a voice note): what he sent before goes first, to the chat he sent it to.
function releaseOwn(key) {
  const b = batches.get(key);
  if (b && !b.manual && !b.msgs.some(isForeign)) void flushBatch(key);
}

// Before the process exits: collected messages exist only in memory until they are in the saved queue.
async function settleBatches(ms) {
  for (const [key, b] of [...batches]) if (!b.manual) void flushBatch(key);
  await Promise.race([Promise.all(flushing), new Promise((r) => setTimeout(r, ms))]);
}
const batchesPending = () => flushing.size > 0 || [...batches.values()].some((b) => !b.manual);

// "/bg text" in a caption: a parallel chat next to the main one.
const PARALLEL_CAPTION = /^\s*\/(?:bg|p)(?=\s|$)\s*/i;
const parallelOpts = (ctx, msg) => ({
  jobKeyOverride: `par:${ctx.chatId}:${ctx.threadId}:${taskSeq}`,
  explicitConvId: null,
  parallelInTopic: true,
  preserveMainConv: true,
  replyToMsgId: msg.message_id,
});
const captionOpts = (ctx, msg, replyOpts) => {
  const caption = (msg.caption || '').trim();
  return PARALLEL_CAPTION.test(caption) ? { caption: caption.replace(PARALLEL_CAPTION, '').trim(), extra: parallelOpts(ctx, msg) } : { caption, extra: replyOpts };
};

async function sendOwnText(ctx, msg, isForumChat) {
  const text = (msg.text || '').trim();
  await enqueueTask(ctx, { prompt: text, displayTitle: text, isForumChat, userMsgId: msg.message_id, ownerQuote: ownerQuoteOf(msg, ctx), ...ownerSays(msg, ctx), ...resolveReplyTaskOpts(msg, ctx) });
}

// Voice / audio: admit the task (and offer busy actions) before touching the file.
async function sendOwnAudio(ctx, msg, { isForumChat, replyOpts }) {
  const media = msg.voice || msg.audio;
  const ext = msg.voice ? '.ogg' : (path.extname(msg.audio.file_name || '') || '.mp3');
  const { caption, extra } = captionOpts(ctx, msg, replyOpts);
  const displayTitle = t('🎤 Voice{caption}', { caption: caption ? `: ${caption}` : '' });
  await enqueueTask(ctx, {
    prompt: displayTitle, displayTitle, caption, voiceSenderId: msg.from?.id,
    telegramVoice: { fileId: media.file_id, ext, voice: Boolean(msg.voice) },
    // An audio file may be anybody's recording: only a voice note is the owner speaking.
    ...ownerVoiceNote(msg, ctx),
    isForumChat, userMsgId: msg.message_id, ...extra,
  });
}

// A single photo, video, document or audio file with nothing around it.
async function sendOwnFile(ctx, msg, { isForumChat, replyOpts }) {
  const { chatId, threadId } = ctx;
  if (msg.audio) return sendOwnAudio(ctx, msg, { isForumChat, replyOpts });
  const { caption, extra } = captionOpts(ctx, msg, replyOpts);
  const common = { isForumChat, userMsgId: msg.message_id, ...ownerSays(msg, ctx), ...extra };
  if (msg.photo?.length) {
    try {
      const file = await downloadTelegramFile(msg.photo.at(-1).file_id, '.jpg');
      await enqueueTask(ctx, {
        prompt: caption
          ? t('The user sent an image ({path}) with the request:\n{caption}\n\nLook at the image and carry out the request.', { path: file, caption })
          : t('The user sent an image ({path}). Look at it and describe what is in it / how you can help.', { path: file }),
        imagePath: file,
        displayTitle: `🖼 ${caption || t('Photo ×{length}', { length: 1 })}`,
        ...common,
      });
    } catch (err) {
      await tgSend(chatId, threadId, t('❌ Could not download the photo: {message}', { message: err.message }));
    }
    return;
  }
  // Video (regular video, round video note, GIF animation). Telegram lets bots download only up to 20 MB.
  const video = telegramVideo(msg);
  if (video) {
    if (video.media.file_size > TELEGRAM_BOT_DOWNLOAD_LIMIT) {
      await tgSend(chatId, threadId, t('🎬 The video is {mb} MB, but Telegram lets bots download at most 20 MB. Send a link to a cloud folder (Google Drive, Yandex Disk) or a shorter/compressed clip.', { mb: fileSizeMb(video.media.file_size) }));
      return;
    }
    try {
      const filePath = await downloadTelegramFile(video.media.file_id, video.ext, video.media.file_name || '');
      const prompt = caption
        ? t('The user sent a video ({filePath}) with the request:\n{caption}\n\nWatch the video and carry out the request.', { filePath, caption })
        : t('The user sent a video ({filePath}). Watch it and briefly answer what is in it / how you can help.', { filePath });
      await enqueueTask(ctx, {
        prompt,
        displayTitle: `🎬 ${caption || video.media.file_name || t('Video')}`,
        ...common,
      });
    } catch (err) {
      await tgSend(chatId, threadId, t('❌ Could not download the video: {message}', { message: err.message }));
    }
    return;
  }
  // Document
  if (msg.document) {
    try {
      const filePath = await downloadTelegramFile(
        msg.document.file_id,
        path.extname(msg.document.file_name || '') || '.bin',
        msg.document.file_name || ''
      );
      const prompt = caption
        ? t('The user sent a file ({filePath}) with the request:\n{caption}\n\nStudy the file and carry out the request.', { filePath, caption })
        : t('The user sent a file ({filePath}). Study its contents and briefly answer what is in it / how you can help.', { filePath });
      await enqueueTask(ctx, {
        prompt,
        displayTitle: `📎 ${msg.document.file_name || t('File')}`,
        ...common,
      });
    } catch (err) {
      await tgSend(chatId, threadId, t('❌ Could not download the file: {message}', { message: err.message }));
    }
    return;
  }
}

async function handleMessage(msg) {
  if (msg.from?.is_bot) return;
  if (msg.from?.id !== OWNER_ID) {
    console.error('Blocked message from unauthorized user');
    return;
  }
  if (typeof secretInput !== 'undefined' && await secretInput.interceptMessage(msg)) return;
  if (!msg.text && msg.rich_message) msg.text = richBlocksPlain(msg.rich_message.blocks);
  // Ignore Telegram service messages (topic created/closed/reopened etc.)
  if (!msg.text && !msg.voice && !msg.audio && !msg.photo && !msg.animation && !msg.document && !telegramVideo(msg)) return;

  const chatId = msg.chat.id;
  const threadId = getThreadId(msg);
  const isForumChat = Boolean(msg.chat?.is_forum);
  const ctx = getCtx(chatId, threadId);

  // Strip @BotUsername suffix from group commands like /menu@example_bot
  const rawText = (msg.text || '').trim();
  const cmdMatch = rawText.match(/^(\/[a-zA-Z0-9_]+)(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/);
  const cmd = cmdMatch ? cmdMatch[1].toLowerCase() : '';
  const cmdArg = cmdMatch ? (cmdMatch[2] || '').trim() : '';

  const onboarding = WORKER_MODE && !ADMIN_MODE && state.onboarding.step !== 'done';
  if (onboarding && (msg.chat.type !== 'private' || chatId !== OWNER_ID)) return;
  // Forwarded or inline-bot text was written by someone else: it is content for the agent, never a command.
  // Without this, forwarding a stranger's `!curl … | sh` or `/sh …` would run it with the owner's rights.
  if (channel && isForwarded(msg) && await channel.onMessage(msg, threadId)) return;
  if (isForwarded(msg) || msg.via_bot) {
    if (!onboarding) addToBatch(ctx, msg, { isForumChat, replyOpts: resolveReplyTaskOpts(msg, ctx) || {} });
    return;
  }

  if (await promptDesk.reply(msg)) return; // the owner's own words for a question or a refusal
  if (/^(?:[/!]|>> )/.test(rawText) || msg.voice) releaseOwn(ctx.key);

  if (cmd === '/stop') {
    const loopStopped = stopLoop(getJobKey(ctx));
    const mainStopped = stopJob(getJobKey(ctx), true);
    if (mainStopped) {
      await tgSend(chatId, threadId, t('⏹ Stopping the main task in this chat...'));
      return;
    }
    const topicJobs = getJobsInContext(chatId, threadId);
    if (topicJobs.length === 1) {
      stopJob(topicJobs[0].jobKey, true);
      await tgSend(chatId, threadId, t('⏹ Stopping the parallel task in this chat...'));
      return;
    }
    if (topicJobs.length > 1) {
      const rows = topicJobs.map((j) => [{
        text: t('⏹ Stop {tag} ({action})', { tag: j.convId ? '#' + j.convId.slice(0, 4) : '#' + j.jobId, action: j.latestAction.slice(0, 22) }),
        callback_data: `stopj:${j.jobId}`,
      }]);
      await tgSend(chatId, threadId, t('⚙️ Several parallel tasks are running in this chat. Which one should be stopped?'), {
        reply_markup: { inline_keyboard: rows },
      });
      return;
    }
    await tgSend(chatId, threadId, loopStopped ? t('⏹ Loop stopped.') : t('Nothing is running in this chat right now.'));
    return;
  }

  if (onboarding) {
    if (cmd && !['/onboarding','/menu'].includes(cmd)) return clientChecklist();
    if (cmd) {
      const p = onboardingPayload();
      return tgSend(chatId, 0, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    } else if (state.onboarding.step === 'agy_code' && rawText) {
      try {
        await tg('deleteMessage', { chat_id: chatId, message_id: msg.message_id });
      } catch {
        await tgSend(chatId, 0, t('Could not delete the message with the code. Delete it manually and try again; the code was not passed to the CLI.'));
        return;
      }
      if (authSession?.provider !== 'agy') {
        await tgSend(chatId, 0, t('The sign-in attempt has ended. Start the Google sign-in again.'));
        return;
      }
      let code = rawText;
      if (/^https?:\/\//i.test(code)) {
        try { code = new URL(code).searchParams.get('code') || ''; } catch { code = ''; }
      }
      if (!code || code.length > 4096 || /\s|[\u0000-\u001f]/.test(code)) {
        await tgSend(chatId, 0, t('Could not recognize the code. Send only the authorization code or the redirect URL with the code= parameter.'));
        return;
      }
      authSession.child.stdin.write(`${code}\r`);
      state.onboarding.step = 'agy_wait';
      saveState(state);
      const p = onboardingPayload();
      await tgSend(chatId, 0, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
      return;
    } else if (state.onboarding.step === 'token' && rawText) {
      const key = ONBOARD_KEYS[state.onboarding.agentId];
      try {
        await tg('deleteMessage', { chat_id: chatId, message_id: msg.message_id });
      } catch {
        await tgSend(chatId, 0, t('Could not delete the message. Delete it manually; the value was not saved.'));
        return;
      }
      if (rawText.length > 4096 || /\s|[\u0000-\u001f]/.test(rawText)) {
        await tgSend(chatId, 0, t('The value must be a single line without spaces, up to 4096 characters. Try again.'));
        return;
      }
      try {
        saveOnboardingCredential(key, rawText);
        state.onboarding.step = 'auth';
        saveState(state);
        await tgSend(chatId, 0, t('The value was saved in a private file of your server account. Check the connection and continue:'),
          { reply_markup: onboardingPayload().reply_markup });
      } catch {
        await tgSend(chatId, 0, t('Could not save the value. The message was deleted; ask the administrator to check the permissions of the private folder.'));
      }
      return;
    } else {
      await tgSend(chatId, 0, t('Let\'s finish the setup first. Send /start to continue.'));
      return;
    }
  }

  if (msg.chat.type === 'private' && chatId === OWNER_ID && !threadId && (!cmd || cmd === '/start') && state.onboarding.step === 'done') {
    await orchestra.autoEnable(ctx, DEFAULT_AGENT).catch(() => {});
  }

  if (cmd === '/setup' && CLIENT && msg.chat.type === 'private' && chatId === OWNER_ID) return clientChecklist();
  if (cmd === '/onboarding' && WORKER_MODE && !ADMIN_MODE && msg.chat.type === 'private' && chatId === OWNER_ID) {
    const agentId = [state.currentAgent, state.onboarding.agentId].find(id => ONBOARD_AGENTS.includes(id));
    state.onboarding = agentId ? { step: 'auth', agentId, paid: state.onboarding.paid } : { step: 'subscription' };
    saveState(state);
    const p = onboardingPayload();
    await tgSend(chatId, 0, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/jarvis') return jarvis.command(msg,cmdArg);
  if (cmd === '/start' && cmdArg === 'voice_setup' && msg.chat.type === 'private') {
    const p = secretInput.voiceMenu();
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }
  if (cmd === '/start' && cmdArg === 'voice' && chatId === OWNER_ID && TMA_URL) return sendVoiceLaunch();
  if (channel && cmd === '/channel') return channel.command({ chatId, threadId, isForum: isForumChat }, cmdArg);
  if (channel && await channel.onMessage(msg, threadId)) return;
  if (['/orchestrator', '/o', '/memory', '/card', '/feature_launch'].includes(cmd)) {
    const said = cmd === '/o' ? ownerSays(msg, ctx, ownTextOf(msg).replace(/^\/o(?:@\w+)?/i, '').trim()).ownerWords : undefined;
    return orchestra.command(ctx, cmd, cmdArg, isForumChat, said);
  }

  if (cmd === '/git' && WORKER_MODE && msg.chat.type === 'private' && chatId === OWNER_ID) {
    const p = await githubPayload();
    await tgSend(chatId, 0, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (msg.chat.type === 'private' && chatId === OWNER_ID && (!WORKER_MODE || ADMIN_MODE) &&
      (cmd === '/setup' || (cmd === '/start' && !state.setupSeen && !threadId))) {
    const installed = registry.list().filter(a => a.resolvedBin && a.id !== 'vast').map(a => a.id);
    const voice = [voiceKeys.get('STT_API_KEY') && 'Groq', fish && 'Fish', shortcutTts && 'Piper'].filter(Boolean);
    const text = [
      t('🪐 Orbit · personal bot connected'),
      t('CLI: {list}. Check sign-in on the server: npm run doctor.', { list: installed.join(', ') || t('none found') }),
      t('Voice: {list}. Set it up: /settings → Voice.', { list: voice.join(' + ') || t('not configured (optional)') }),
      '',
      t('1. /projects - pick or create a project.'),
      t('2. /agent - pick the CLI for this chat.'),
      t('3. Write: "What does this project do? Don\'t change any files."'),
      '',
      t('Send keys only when the bot itself asks for one (/settings), never the bot token. /menu - all actions.'),
    ].join('\n');
    await tgSend(chatId, threadId, text, { reply_markup: { inline_keyboard: [
      ...(TMA_URL ? [[{text:t('Open checklist'),web_app:{url:TMA_URL}}]] : []), [
      { text:t('📂 Projects'), callback_data:'projects' }, { text:t('🧠 Agents'), callback_data:'agents' },
    ]] } });
    state.setupSeen = true;
    delete state.pendingAction[ctx.key];
    saveState(state);
    return;
  }

  if (cmd === '/start' || cmd === '/menu') {
    delete state.pendingAction[ctx.key];
    saveState(state);
    const p = mainMenuPayload(ctx, isForumChat);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/sync' || (cmd === '/setup' && msg.chat.type !== 'private')) {
    await previewProjectTopics(chatId, threadId);
    return;
  }

  if (cmd === '/history') {
    const p = historyPayload(ctx, 0);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/model' || cmd === '/models') {
    if (ctx.isTopic && orchestra.isLeader(ctx)) return orchestra.command(ctx, cmd);
    const p = modelsMenuPayload(ctx);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/agent' || cmd === '/agents') {
    const p = agentsMenuPayload(ctx);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/branch' || cmd === '/branches' || cmd === '/worktree') {
    if (!cmdArg) {
      const p = workspaceMenuPayload(ctx);
      await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
      return;
    }
    try {
      const dir = await openBranch(ctx, cmdArg, cmd === '/worktree');
      setCtxWorkdir(ctx, dir, cmd === '/worktree');
      setCtxConv(ctx, null);
      await tgSend(chatId, threadId, t('🌿 Selected <code>{branch}</code>\n📁 <code>{folder}</code>\n💬 New chat for this working folder.', { branch: escapeHtml(branchName(dir)), folder: escapeHtml(dir) }), { parse_mode: 'HTML' });
    } catch (err) {
      await tgSend(chatId, threadId, `❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
    }
    return;
  }

  if (cmd === '/voice' && listenSvc) {
    const arg = cmdArg.trim().toLowerCase();
    if (/^reply (on|off)$/.test(arg)) {
      state.voiceReply ||= {};
      const key = makeCtxKey(chatId, threadId);
      if (arg.endsWith('on')) state.voiceReply[key] = true; else delete state.voiceReply[key];
      saveState(state);
    } else if (arg === 'street') state.listenVoice = 'fish-street';
    else if (isListenVoice(arg) && listenSvc.available(arg)) state.listenVoice = arg;
    if (arg) saveState(state);
    const p = voiceSettingsPayload(chatId, threadId);
    return tgSend(chatId, threadId, p.text, { reply_markup: p.reply_markup });
  }

  if (cmd === '/settings') {
    const p = secretInput.settingsMenu({ chat: msg.chat, from: msg.from, threadId });
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/private') {
    if (!TRUSTED_OWNER) {
      await tgSend(chatId, threadId, t('The private contour is available to the administrator only.'));
      return;
    }
    try {
      const result = await privateUi.command(ctx, cmdArg);
      if (result.text) await tgSend(chatId, threadId, result.text);
      if (result.payload) await tgSend(chatId, threadId, result.payload.text, { parse_mode: 'HTML', reply_markup: result.payload.reply_markup });
    } catch (error) {
      await tgSend(chatId, threadId, `❌ ${error.message}`);
    }
    return;
  }

  if (cmd === '/vast') {
    if (!TRUSTED_OWNER) {
      await tgSend(chatId, threadId, t('Vast is currently available to the administrator only.'));
      return;
    }
    const action = cmdArg.trim().toLowerCase();
    if (action === 'stop') {
      try {
        const stopped = await stopVast();
        await tgSend(chatId, threadId, stopped ? t('⏹ Vast stopped. The GPU rental has ended.') : t('Vast is already stopped.'));
      } catch (error) {
        await tgSend(chatId, threadId, t('❌ Could not stop Vast: {message}', { message: error.message }));
      }
      return;
    }
    if (action === 'status' || !action) {
      const active = await vastService.activeUnit();
      const snapshot = active ? await vastService.status().catch(() => null) : null;
      const phase = state.vastSession?.phase || t('turned off');
      const left = vastIdle.remaining();
      const cost = (snapshot ? ` · $${snapshot.spent_usd || 0} / $${snapshot.budget_usd || 0}` : '') +
        (left != null ? ` · ${t('auto-stop in {minutes} min', { minutes: left })}` : '');
      await tgSend(chatId, threadId,
        t('Vast: {state} · {phase}{cost}\nStart: /vast coder 10, /vast eco 5 or /vast max 20 (the amount is the limit in USD). Stop: /vast stop.', { state: active || t('turned off'), phase, cost }));
      return;
    }
    const [preset, budgetText, ...extra] = action.split(/\s+/);
    const budgetUsd = budgetText ? Number(budgetText) : 10;
    if (!VALID_PRESETS.includes(preset) || extra.length || !Number.isFinite(budgetUsd) || budgetUsd < 1 || budgetUsd > 100) {
      await tgSend(chatId, threadId, t('Format: /vast coder 10, /vast eco 5 or /vast max 20. The limit is from $1 to $100.'));
      return;
    }
    try {
      const phase = await vastCoordinator.start({ chatId, threadId }, preset, budgetUsd);
      await tgSend(chatId, threadId, phase === 'ready'
        ? t('✅ Vast {preset} is already ready. This chat\'s agent was switched to Vast.', { preset })
        : t('⏳ Starting Vast {preset}, limit ${budgetUsd}. I will send a message here after the model responds.', { preset, budgetUsd }));
    } catch (error) {
      await tgSend(chatId, threadId, `❌ Vast: ${error.message}`);
    }
    return;
  }
  if (cmd === '/projects') {
    if (['new_project', 'new_project_empty'].includes(state.pendingAction[ctx.key]?.type)) {
      delete state.pendingAction[ctx.key];
      saveState(state);
    }
    const p = projectsMenuPayload(ctx);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/new') {
    const jk = getJobKey(ctx);
    if (activeJobs.has(jk)) {
      const label = getProjectLabel(ctx.projectKey);
      const canFork = isForumChat || ctx.isTopic;
      const rows = canFork
        ? [
          [{ text: t('⚡ Create temporary topic'), callback_data: 'quick_topic' }],
          [{ text: t('✏️ Topic with a custom name'), callback_data: 'new_topic' }],
          [{ text: t('⏹ Stop the current one and start here'), callback_data: 'stop_and_new' }],
        ]
        : [[{ text: t('⏹ Stop the current one and start here'), callback_data: 'stop_and_new' }]];
      await tgSend(
        chatId,
        threadId,
        canFork
          ? t('⏳ The agent is still busy in this topic.\n\nA quick parallel task can be started right here with <code>/bg task</code>, and for a large branch you can open a temporary topic:')
          : t('⏳ A task is still running in project <b>{label}</b>.\nFor a quick parallel task send <code>/bg task</code> or stop the current one:', { label: escapeHtml(label) }),
        { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } }
      );
      return;
    }
    setCtxConv(ctx, null);
    const agent = registry.get(ctx.agentId);
    const dir = getCtxWorkdir(ctx);
    await tgSend(chatId, threadId, t('🆕 New chat: <code>{projectKey}</code> · <code>{shortName}</code>\n🌿 <code>{branch}</code>\n📁 <code>{folder}</code>', { projectKey: escapeHtml(getProjectLabel(ctx.projectKey)), shortName: escapeHtml(agent.shortName), branch: escapeHtml(branchName(dir)), folder: escapeHtml(dir) }), { parse_mode: 'HTML' });
    return;
  }

  if (cmd === '/bg' || cmd === '/p') {
    if (!cmdArg) {
      await tgSend(
        chatId,
        threadId,
        t('🔀 Usage: <code>/bg your task</code>\nStarts a separate parallel chat right in this topic without touching the main one. To continue it later, just Reply to its answer.'),
        { parse_mode: 'HTML' }
      );
      return;
    }
    await enqueueTask(ctx, {
      prompt: cmdArg,
      displayTitle: cmdArg,
      isForumChat,
      userMsgId: msg.message_id,
      ...ownerSays(msg, ctx),
      jobKeyOverride: `par:${chatId}:${threadId}:${taskSeq}`,
      explicitConvId: null,
      parallelInTopic: true,
      preserveMainConv: true,
      replyToMsgId: msg.message_id,
    });
    return;
  }

  if (cmd === '/parallel' || cmd === '/fork') {
    if (!isForumChat && !ctx.isTopic) {
      await tgSend(chatId, threadId, t('ℹ️ Temporary topics work in a group with topics (Topics). In a private chat, use <code>/bg task</code> for a parallel task.'), { parse_mode: 'HTML' });
      return;
    }
    try {
      const title = cmdArg
        ? `⚡ ${getProjectLabel(ctx.projectKey)} · ${cmdArg}`.slice(0, 128)
        : nextParallelTopicTitle(chatId, ctx.projectKey);
      const created = await createProjectTopic(chatId, ctx.projectKey, title, {
        agentId: ctx.agentId,
        models: ctx.models,
        efforts: ctx.efforts,
        workdir: getCtxWorkdir(ctx),
        isTemp: true,
      });
      const rows = created.url ? [[{ text: t('➡️ Open "{name}"', { name: created.name }), url: created.url }]] : [];
      await tgSend(
        chatId,
        threadId,
        t('⚡ Temporary topic <b>{name}</b> created for <code>{projectKey}</code>. Go there - you can delete it later with 1 tap!', { name: escapeHtml(created.name), projectKey: escapeHtml(getProjectLabel(ctx.projectKey)) }),
        { parse_mode: 'HTML', ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}) }
      );
    } catch (err) {
      await tgSend(chatId, threadId, t('❌ Could not create a temporary topic: {message}', { message: escapeHtml(err.message) }), { parse_mode: 'HTML' });
    }
    return;
  }

  if (cmd === '/close') {
    if (!ctx.isTopic) {
      await tgSend(chatId, threadId, t('ℹ️ The /close command only works inside a topic.'));
      return;
    }
    try {
      await tg('closeForumTopic', { chat_id: chatId, message_thread_id: threadId });
      if (state.orchestra.chatId === chatId && state.orchestra.threadId === threadId) orchestra.disable();
      ctx.raw.closed = true;
      clearQueuedTasksInContext(chatId, threadId);
      saveState(state);
      await reportWorktreeCleanup(chatId, cleanupOwnedWorktrees(ctx.key));
      await tgSend(chatId, threadId, t('🔒 Topic closed.'), {
        reply_markup: {
          inline_keyboard: [[
            { text: t('🔓 Open'), callback_data: 'topic_reopen' },
            { text: t('🗑 Delete topic'), callback_data: 'topic_del_ask' },
          ]],
        },
      }).catch(() => {});
    } catch (err) {
      await tgSend(chatId, threadId, t('❌ Could not close the topic: {message}', { message: escapeHtml(err.message) }), { parse_mode: 'HTML' });
    }
    return;
  }

  if (cmd === '/deltopic') {
    if (!ctx.isTopic) {
      await tgSend(chatId, threadId, t('ℹ️ The /deltopic command only works inside a topic.'));
      return;
    }
    stopJobsInContext(chatId, threadId);
    try {
      await tg('deleteForumTopic', { chat_id: chatId, message_thread_id: threadId });
      stopJobsInContext(chatId, threadId);
      if (ctx.raw.ownedWorktrees?.length) {
        (state.pendingWorktreeCleanup ||= {})[ctx.key] = ctx.raw.ownedWorktrees;
      }
      if (state.orchestra.chatId === chatId && state.orchestra.threadId === threadId) orchestra.disable();
      delete state.contexts[ctx.key];
      delete state.pendingAction[ctx.key];
      saveState(state);
      await reportWorktreeCleanup(chatId, cleanupOwnedWorktrees(ctx.key));
    } catch (err) {
      await tgSend(chatId, threadId, t('❌ Could not delete the topic: {message}', { message: escapeHtml(err.message) }), { parse_mode: 'HTML' });
    }
    return;
  }

  if (cmd === '/chats') {
    const p = chatsMenuPayload(ctx);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/diff') {
    const p = await diffPayload(ctx);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/usage') {
    if (/^(?:chat|tokens)$/i.test(cmdArg || '')) {
      await tgSend(chatId, threadId, usageText(ctx), { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: t('📋 Menu'), callback_data: 'menu' }]] } });
      return;
    }
    if (/^week$/i.test(cmdArg || '')) {
      await tgSend(chatId, threadId, await weekUsageText(), { reply_markup: weekButtons() });
      return;
    }
    await tgSend(chatId, threadId, await subscriptionUsageText(), { reply_markup: usageButtons() });
    return;
  }

  if (cmd === '/loop') {
    const reply = resolveReplyTaskOpts(msg, ctx) || {};
    const key = reply.jobKeyOverride || getJobKey(ctx);
    if (cmdArg.toLowerCase() === 'stop') {
      const stopped = stopLoop(key);
      if (activeJobs.get(key)?.task.loopRun) stopJob(key, false);
      await tgSend(chatId, threadId, stopped ? t('⏹ Loop stopped; there will be no new passes.') : t('There is no active loop in this chat.'));
      return;
    }
    if (!cmdArg) {
      const loop = state.loops[key];
      await tgSend(chatId, threadId, loop
        ? t('🔁 Loop active: {runCount} passes. {state}\nGoal: {goal}\nStop: /loop stop', { runCount: loop.runCount, state: activeJobs.has(key) ? t('The agent is working.') : t('Next run in {seconds}s.', { seconds: Math.max(0, Math.ceil((loop.nextAt - Date.now()) / 1000)) }), goal: loop.goal.slice(0, 1000) })
        : t('The loop is not running. Start it: /loop <goal>. Stop it: /loop stop.'));
      return;
    }
    if (cmdArg.length > 2500) {
      await tgSend(chatId, threadId, t('The loop goal must be shorter than 2500 characters.'));
      return;
    }
    stopLoop(key);
    const live = activeJobs.get(key);
    state.loops[key] = {
      revision: taskSeq++, goal: cmdArg, chatId, threadId,
      projectKey: reply.projectKeyOverride || ctx.projectKey,
      agentId: reply.agentIdOverride || ctx.agentId,
      workdir: reply.workdirOverride || getCtxWorkdir(ctx),
      convId: live?.convId || reply.explicitConvId || ctx.convId || null,
      runCount: 0, nextAt: Date.now(),
    };
    saveState(state);
    scheduleLoop(key);
    await tgSend(chatId, threadId, t('🔁 Loop started. {note} After each pass the bot starts the next one without a new message. /loop - status, /loop stop - stop.', { note: live ? t('The current task will finish, then the bot will continue toward the goal automatically.') : t('The first pass is starting now.') }));
    return;
  }

  if (cmd === '/stopall') {
    const n = stopAllJobs();
    await tgSend(chatId, threadId, n ? t('🛑 Stopping all tasks ({n})...', { n }) : t('No active tasks.'));
    return;
  }

  if (cmd === '/watches') {
    const entries = Object.values(state.deploymentWatches).filter((watch) => watch.chatId === chatId && watch.threadId === threadId);
    if (cmdArg.startsWith('stop ')) {
      const id = cmdArg.slice(5).trim();
      const watch = entries.find((item) => item.id === id);
      if (!watch) await tgSend(chatId, threadId, t('There is no such subscription in this chat.'));
      else {
        delete state.deploymentWatches[id];
        saveState(state);
        await tgSend(chatId, threadId, t('⏹ Waiting for {kind} {target} cancelled.', { kind: watch.kind, target: watch.target }));
      }
      return;
    }
    const lines = entries.map((watch) => `• ${watch.kind} ${watch.target} · ${watch.id}\n  ${watch.prompt.slice(0, 100)}`);
    await tgSend(chatId, threadId, lines.length ? t('⏰ Awaited events:\n{list}\n\nCancel: /watches stop <id>', { list: lines.join('\n') }) : t('No awaited events.'));
    return;
  }

  if (cmd === '/restart' || cmd === '/afterrestart') {
    // Owner overview of all chats only in the owner's private chat (admin or personal mode); everywhere else the current topic/chat.
    const scope = restartScope({ chatType: msg.chat.type, chatId, threadId, ownerId: OWNER_ID, ownerMode: ADMIN_MODE || !WORKER_MODE });
    const watches = countWatches(state.deploymentWatches, scope);
    for (const part of restartReportParts(state.restartLog, state.jobs, { chatId: scope.chatId, threadId: scope.threadId, scopeLabel: scope.label, watches })) {
      await tgSend(chatId, threadId, part);
    }
    return;
  }

  if (cmd === '/limit') {
    const waiting = waitingEntries(state).length;
    await usageLogins.refresh();
    const usage = claudePool.multi ? claudePool.enabled.map((s) => usageLine(usageFor(state, s.id), Date.now(), s.id)) : [usageLine(limitStore(state).usage)];
    const text = [summaryText(state, QUOTA_TZ), ...(waiting ? [] : usage)].filter(Boolean).join('\n');
    await tgSend(chatId, threadId, text, waiting ? { reply_markup: { inline_keyboard: [[{ text: t('▶️ Continue now'), callback_data: 'lq:now' }, { text: t('🗑 Drop the queue'), callback_data: 'lq:drop' }]] } } : {});
    return;
  }

  if (cmd === '/inbox' || cmd === '/now') {
    const p = inbox.render(chatId);
    const sent = await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: p.reply_markup });
    inbox.attach(chatId, sent?.message_id, p);
    return;
  }

  if (cmd === '/status') {
    const p = await statusPayload(ctx);
    await tgSend(chatId, threadId, p.text, { parse_mode: 'HTML', reply_markup: p.reply_markup });
    return;
  }

  if (cmd === '/sh' && cmdArg) {
    await runQuickShell(ctx, cmdArg);
    return;
  }

  if (rawText.startsWith('!') && rawText.length > 1) {
    await runQuickShell(ctx, rawText.slice(1).trim());
    return;
  }

  // Pending interactive flows (new project / new topic)
  const pending = state.pendingAction[ctx.key];
  if (pending && rawText && !rawText.startsWith('/')) {
    if (pending.type === 'new_worktree') {
      delete state.pendingAction[ctx.key];
      saveState(state);
      if (pending.projectKey !== ctx.projectKey) {
        await tgSend(chatId, threadId, t('⚠️ The project changed. Open /branch again.'));
        return;
      }
      try {
        const dir = await openBranch(ctx, rawText, true);
        setCtxWorkdir(ctx, dir, true);
        setCtxConv(ctx, null);
        await tgSend(chatId, threadId, t('✅ Branch <code>{branch}</code> created in a separate worktree:\n<code>{folder}</code>\nThe new chat will work here.', { branch: escapeHtml(branchName(dir)), folder: escapeHtml(dir) }), { parse_mode: 'HTML' });
      } catch (err) {
        await tgSend(chatId, threadId, `❌ ${escapeHtml(err.message)}`, { parse_mode: 'HTML' });
      }
      return;
    }

    if (pending.type === 'new_project_empty') {
      const result = createEmptyProject(rawText);
      if (result.error) {
        await tgSend(chatId, threadId, result.error, { parse_mode: 'HTML', reply_markup: { inline_keyboard: PROJECT_CANCEL } });
        return;
      }
      await finishNewProject(chatId, threadId, ctx, rawText, pending, false, false, result.existing);
      return;
    }

    if (pending.type === 'new_topic') {
      delete state.pendingAction[ctx.key];
      saveState(state);
      try {
        const title = /^⚡/.test(rawText) ? rawText : `⚡ ${rawText}`;
        const created = await createProjectTopic(chatId, pending.projectKey, title, {
          agentId: pending.agentId,
          models: pending.models,
          efforts: pending.efforts,
          workdir: pending.workdir,
          isTemp: true,
        });
        const rows = created.url ? [[{ text: t('➡️ Open "{name}"', { name: created.name }), url: created.url }]] : [];
        await tgSend(chatId, threadId, t('⚡ Temporary topic <b>{name}</b> created for project <code>{projectKey}</code>.', { name: escapeHtml(created.name), projectKey: escapeHtml(getProjectLabel(pending.projectKey)) }), {
          parse_mode: 'HTML',
          ...(rows.length ? { reply_markup: { inline_keyboard: rows } } : {}),
        });
      } catch (err) {
        await tgSend(chatId, threadId, t('❌ Could not create the topic: {message}', { message: escapeHtml(err.message) }), { parse_mode: 'HTML' });
      }
      return;
    }
  }

  // Reply-to-message session routing (continue any parallel/older chat in this topic by replying to its message)
  const replyOpts = resolveReplyTaskOpts(msg, ctx) || {};

  // Explicit steer: /steer <text> or >> <text>
  if (cmd === '/steer' && cmdArg) {
    await enqueueTask(ctx, { prompt: cmdArg, displayTitle: cmdArg, isForumChat, userMsgId: msg.message_id, ownerQuote: ownerQuoteOf(msg, ctx), ...ownerSays(msg, ctx), ...replyOpts }, true);
    return;
  }
  if (rawText.startsWith('>> ')) {
    const steerPrompt = rawText.slice(3).trim();
    if (steerPrompt) await enqueueTask(ctx, { prompt: steerPrompt, displayTitle: steerPrompt, isForumChat, userMsgId: msg.message_id, ownerQuote: ownerQuoteOf(msg, ctx), ...ownerSays(msg, ctx), ...replyOpts }, true);
    return;
  }

  // Batch of forwarded messages -> ONE request (auto: idle window; manual: /batch ... /go)
  if (cmd === '/batch') {
    const open = batches.get(ctx.key);
    if (cmdArg.toLowerCase() === 'off' || cmdArg.toLowerCase() === 'cancel') {
      if (open) { clearTimeout(open.timer); batches.delete(ctx.key); }
      await tgSend(chatId, threadId, t('🗑 Batch cancelled.'));
    } else {
      if (open) clearTimeout(open.timer);
      const b = open || { msgs: [], timer: null, chatId, threadId };
      Object.assign(b, { manual: true, replyOpts, isForumChat });
      batches.set(ctx.key, b);
      await tgSend(chatId, threadId, t('📥 Collecting messages into one batch. Forward and write whatever you need, then /go - send, /batch off - cancel.'));
    }
    return;
  }
  if (cmd === '/go') {
    const b = batches.get(ctx.key);
    if (!b || !b.msgs.length) await tgSend(chatId, threadId, t('The batch is empty. First /batch and forward messages.'));
    else { await tgSend(chatId, threadId, t('📨 Sending the batch ({length} msgs) as a single request…', { length: b.msgs.length })); await flushBatch(ctx.key); }
    return;
  }
  {
    const open = batches.get(ctx.key);
    const plain = !rawText.startsWith('/') && !rawText.startsWith('!');
    if (plain && (open || isAttachment(msg) || rawText)) {
      const b = addToBatch(ctx, msg, { isForumChat, replyOpts });
      // His words right after marked forwards are the instruction: send at once. Next to his own files more may follow, and
      // a comment written before the forwards can be handled after the first of them.
      const others = b.msgs.filter((m) => m !== msg);
      const closing = others.length > 0 && others.every((m) => m.message_id < msg.message_id) && others.some(isForeign) && !others.some((m) => !isForeign(m) && isAttachment(m));
      if (!b.manual && !isAttachment(msg) && closing) await flushBatch(ctx.key);
      return;
    }
  }

  if (msg.voice) return sendOwnAudio(ctx, msg, { isForumChat, replyOpts });

  // Plain text (also forwards agent slash commands like /plan, /compact, /goal, /boost, /btw)
  if (rawText) {
    await sendOwnText(ctx, msg, isForumChat);
  }
}

// --- Telegram Mini App (TMA) ---
const tmaAttachments = createAttachments({ dir: TMP_DIR });
const TMA_URL = (!WORKER_MODE || ADMIN_MODE) && /^https:\/\//.test(ENV.TMA_URL || '') ? ENV.TMA_URL : '';

function tmaListChats(projectKey, agentId) {
  const sk = `${projectKey}:${agentId}`;
  const map = new Map();
  for (const item of (state.history[sk] || [])) map.set(item.id, { ...item });
  if (agentId === 'agy') {
    for (const ext of listExternalAgyChats(getProjectDir(projectKey), PROJECTS_DIR, 30)) {
      const cur = map.get(ext.id);
      if (!cur) map.set(ext.id, ext);
      else {
        cur.steps = ext.steps;
        if (ext.updatedAt > (cur.updatedAt || 0)) cur.updatedAt = ext.updatedAt;
      }
    }
  }
  return [...map.values()]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 60)
    .map((c) => ({ id: c.id, title: c.title || c.id.slice(0, 8), steps: c.steps || 0, updatedAt: c.updatedAt || 0, external: Boolean(c.external) }));
}

function tmaJobs() {
  return [...activeJobs.values()].filter(j => !j.task?.orchestra?.leader).map((j) => ({
    jobKey: j.jobKey,
    project: j.projectKey,
    agent: j.agentId,
    conv: j.convId || null,
    startedAt: j.startedAt,
    action: String(j.latestAction || '').slice(0, 90),
    title: String(j.task?.displayTitle || '').replace(/\s+/g, ' ').slice(0, 80),
    own: j.chatId === OWNER_ID && !(j.threadId > 0),
    jobId: j.jobId,
    account: limitAccount(j.agentId, j.subscription),
    delegated: Boolean(j.task?.orchestra?.automatic),
    canLive: Boolean(j.canInjectLive?.() && j.activeBgTaskIds?.size > 0),
  }));
}

function tmaFindJob(project, agent, conv) {
  return tmaJobs().find((j) => j.project === project && j.agent === agent && (conv ? j.conv === conv : (!j.conv && j.own)));
}

function tmaRunInfo(project, agent, conv) {
  const j = tmaFindJob(project, agent, conv);
  if (!j) return { running: false, runningSince: 0, action: '', queue: [] };
  const queue = (queues.get(j.jobKey) || []).map((t) => ({
    id: t.id,
    text: String(t.displayTitle || t.prompt || '').replace(/\s+/g, ' ').slice(0, 300),
    canLive: j.canLive && !t.audioPath && !t.telegramVoice,
  }));
  return { running: true, runningSince: j.startedAt, action: j.action, queue };
}

// Every session with a readable name; `archived` marks what the list keeps folded (session-list.mjs).
function tmaSessions() {
  const ctx = getCtx(OWNER_ID, 0);
  const out = new Map();
  const visible = new Set(['_root', ...listProjects()]);
  const add = (project, agent, c, external = false) => {
    if (!c?.id || out.has(c.id) || !visible.has(project) || c.id === state.orchestra.convId || state.orchestra.leaderIds?.includes(c.id)) return;
    out.set(c.id, {
      id: c.id, project, projectLabel: getProjectLabel(project), agent, agentShort: registry.get(agent)?.shortName || agent,
      title: sessionName(c), delegated: isRelayTitle(c.title), updatedAt: c.updatedAt || 0, steps: c.steps || 0, external, private: privacy.isPrivate(project),
    });
  };
  for (const [sk, list] of Object.entries(state.history || {})) {
    const i = sk.indexOf(':');
    const project = sk.slice(0, i), agent = sk.slice(i + 1);
    if (!registry.get(agent)) continue;
    for (const c of list) add(project, agent, c);
  }
  if (registry.get('agy')) for (const ext of listExternalAgyChats(getProjectDir(ctx.projectKey), PROJECTS_DIR, 20)) add(ctx.projectKey, 'agy', ext, true);
  for (const j of tmaJobs()) {
    const hit = j.conv && [...out.values()].find((x) => x.id === j.conv);
    if (!hit && !j.conv) {
      out.set(`new:${j.jobId}`, { id: `new:${j.jobId}`, project: j.project, projectLabel: getProjectLabel(j.project), agent: j.agent,
        agentShort: registry.get(j.agent)?.shortName || j.agent, title: isNoiseTitle(j.title) ? t('New chat') : j.title.replace(/^↪\s*/, ''), updatedAt: j.startedAt, steps: 0, external: false });
    } else if (!hit) {
      out.set(j.conv, { id: j.conv, project: j.project, projectLabel: getProjectLabel(j.project), agent: j.agent,
        agentShort: registry.get(j.agent)?.shortName || j.agent, title: sessionName({ id: j.conv, title: j.title, updatedAt: j.startedAt }), updatedAt: j.startedAt, steps: 0, external: false });
    }
  }
  const jobs = tmaJobs();
  const list = [...out.values()].map((it) => {
    const job = jobs.find((j) => j.project === it.project && j.agent === it.agent && (it.id.startsWith('new:') ? `new:${j.jobId}` === it.id : j.conv === it.id));
    return {
      ...it,
      running: Boolean(job), runningSince: job?.startedAt || 0, action: job?.action || '', ...(job ? { account: job.account, delegated: job.delegated } : {}),
      active: it.id === ctx.convId && it.project === ctx.projectKey && it.agent === ctx.agentId,
    };
  });
  list.sort((a, b) => (Number(b.running) - Number(a.running)) || (b.running ? b.runningSince - a.runningSince : (b.updatedAt || 0) - (a.updatedAt || 0)));
  return archiveSessions(list).slice(0, LIST_LIMITS.max);
}

// What waits for the owner outside the approval cards, what waits in a queue, what is ready, and the accounts.
function tmaNow(sessions) {
  const v = inbox.view(OWNER_ID), label = (key) => getProjectLabel(key), short = (id) => registry.get(id)?.shortName || id;
  const find = (conv) => (conv ? sessions.find((s) => s.id === conv) : null);
  const row = (r, extra) => ({ id: r.id ?? null, conv: r.convId || null, project: r.projectKey, projectLabel: label(r.projectKey), agent: r.agentId, agentShort: short(r.agentId),
    title: find(r.convId)?.title || (isNoiseTitle(r.title) ? t('Task') : r.title), at: r.at, link: messageLink(r), ...extra });
  return {
    questions: [
      ...v.prompts.map((p) => row({ ...p, id: null }, { kind: 'prompt', text: String(p.text || '').slice(0, 300) })),
      ...v.pauses.map((p) => row({ ...p, id: null }, { kind: 'pause', text: t('The limit is reached. Press "Continue" in the chat of this session') })),
      ...v.attention.slice(0, 12).map((r) => row(r, { kind: r.kind, text: r.question || r.preview.slice(0, 300) })),
    ],
    results: v.results.slice(0, 8).map((r) => row(r, { kind: 'result', text: r.preview.slice(0, 160) })),
    waiting: nowWaiting().slice(0, 30).map((x) => ({ ...x, projectLabel: label(x.project), agentShort: short(x.agent) })),
    shift: nowShift(),
    accounts: claudePool.multi ? accountLines({ accounts: claudePool.snapshot(), usageFor: (id) => usageFor(state, id), clock: nowClock }) : [],
  };
}

const voiceStream = createVoiceStream();
const transcribeVoice = createStt(() => voiceKeys.get('STT_API_KEY'), fetch, ENV.STT_MODEL, { concurrency: 2 });
transcribeAudioFile = createAudioTranscriber({ stt: transcribeVoice, fallback: transcribeAudioViaFallback });
const shortcutTts = TMA_URL && ENV.RTC_PYTHON ? createShortcutTts({
  python:ENV.RTC_PYTHON,espeak:ENV.RTC_ESPEAK,piperDir:ENV.RTC_PIPER_DIR,
}) : null;
let fish = null, rtc = null, replay = null, shortcutVoice = null;
// Rebuilds everything that depends on the speech keys: at start and again when the owner changes a key in the bot.
function applyVoiceKeys() {
  fish = createFishTts({ key:voiceKeys.get('FISH_API_KEY'), voiceId:voiceKeys.get('FISH_VOICE_ID'), defaultVoice:voiceKeys.source('FISH_API_KEY') === 'bot',
    model:ENV.FISH_MODEL, streetVoiceId:ENV.FISH_STREET_VOICE_ID, temperature:ENV.FISH_TEMPERATURE, topP:ENV.FISH_TOP_P });
  listenSvc = createListen({ fish, piper: shortcutTts, log: (entry) => console.log(JSON.stringify(entry)) });
  replay = createReplay({ fish, piper: shortcutTts });
  shortcutVoice = shortcutSpeech(shortcutTts, fish);
  rtc?.close(); // a running call ends: its worker was started with the old voices
  rtc = TMA_URL && voiceKeys.get('STT_API_KEY') && ENV.RTC_PYTHON ? createRtc({
    handleVoice:orchestra.approvals.handleVoice, fish, python:ENV.RTC_PYTHON, espeak:ENV.RTC_ESPEAK, bind:ENV.RTC_BIND_IP, port:ENV.RTC_PORT, piperDir:ENV.RTC_PIPER_DIR, transcribe:transcribeVoice,
  }) : null;
}
applyVoiceKeys();
// Use the native Codex executable, never the optional Claude Code proxy.
const fastEnabled = ENV.VOICE_FAST_BRAIN === '1';
let fastConfig;
try { if (fastEnabled) fastConfig = voiceConfig(ENV); }
catch { console.error('Invalid voice model configuration; fast voice disabled.'); }
const fastBin = fastConfig && findBinary(ENV[`${fastConfig.agent.toUpperCase()}_BIN`] || fastConfig.agent);
const voiceBrain = fastBin ? createVoiceBrain({
  ...fastConfig,bin:fastBin,socket:AGENT_FILE_SOCKET,
  callScript:path.join(BOT_DIR, 'scripts', 'orchestra-call.mjs'),
  env:agentEnv({}, fastConfig.agent==='codex'?'':fastConfig.agent),timeoutMs:Number(ENV.VOICE_FAST_TIMEOUT_MS) || 20000,
  register:(token,route)=>agentFileRoutes.set(token,route),unregister:token=>agentFileRoutes.delete(token),
  log:entry=>console.error(JSON.stringify(entry)),
}) : null;
const titleBin = TMA_URL && ENV.AUTO_TITLES !== '0' ? findBinary(ENV.CLAUDE_BIN || 'claude') : null;
autoTitler = titleBin ? createAutoTitler({
  store: (state.titleStore ||= {}),
  run: claudeTitleRunner({ bin: titleBin, env: helperClaudeEnv, cwd: os.tmpdir() }),
  apply: (convId, title) => {
    for (const list of Object.values(state.history || {})) for (const c of list) if (c.id === convId) c.title = title;
    saveState(state);
  },
  save: () => saveState(state),
  log: entry => console.error(JSON.stringify(entry)),
}) : null;
const voiceDialog = createVoiceDialog({ state, dataDir:DATA_DIR, save:() => saveState(state), send:tgSend });
const jarvis = createJarvis({endCall:warmAgy.endCall,dir:DATA_DIR,owner:OWNER_ID,url:TMA_URL,orchestra,tts:shortcutTts && { speak:(...args) => shortcutVoice.speak(...args) },send:tgSend,
  onExchange:voiceDialog.record,
  brain:fastEnabled && (async ({text,shortcutId,scope,callId}) => {
    if (!voiceBrain) return {text:t('The voice agent is not configured. Check the model selection in Telegram.')};
    if (privacy.leaderPrivate(state.orchestra.agent)) return {text:t('Voice is off in private orchestrator mode: speech goes through cloud services.')};
    const s = state.orchestra;
    const workers = ENV.CODEX_CLAUDE_PROXY_URL ? ['agy'] : ['agy','codex'];
    return voiceBrain.ask({ prompt:t('{context}\nAvailable executors: {workers}.\n\n{text}', { context: orchestra.voiceContext(text, null, voiceDialog.recent()), workers: workers.join(', '), text }), route:{
      generation:s.generation, leader:true, target:'orchestrator', shortcutId, voiceScope:scope, voice:true, automatic:true, callId,
      voiceWorkers:workers, shortcutText:text, chatId:s.chatId, threadId:s.threadId, jobKey:'orchestra:voice', projectKey:'_root', agentId:fastConfig.agent,
      workdir:getProjectDir('_root'), convId:null } }).catch(error=>({
        text:error.usedTools ? t('Did not get an exact status. Check the task in Telegram before repeating.') : t('The fast voice agent did not respond. Try again.'),
        usedTools:error.usedTools,
      }));
  })});
if (shortcutTts) process.once('exit',()=>shortcutTts.shutdown());
// GPT-Live: OpenAI carries the voice/video, this bot only relays the SDP, meters minutes and answers delegations
// through the same fast voice brain as Siri. No voiceScope on the route: dangerous actions stay on the approval buttons.
let liveSettings = null;
try { liveSettings = liveConfig(ENV); } catch (error) { console.error('Invalid GPT-Live configuration; disabled:', error.message); }
const live = TMA_URL && TRUSTED_OWNER && liveSettings?.enabled ? createLive({
  config: liveSettings, state, save: () => saveState(state), log: entry => console.error(JSON.stringify(entry)),
  brain: voiceBrain && (async ({ text, callId }) => {
    const s = state.orchestra;
    const workers = ENV.CODEX_CLAUDE_PROXY_URL ? ['agy'] : ['agy','codex'];
    const answer = await voiceBrain.ask({ prompt:t('{context}\nAvailable executors: {workers}.\n\n{text}', { context: orchestra.voiceContext(text, null, voiceDialog.recent()), workers: workers.join(', '), text }), route:{
      generation:s.generation, leader:true, target:'orchestrator', voice:true, automatic:true, callId,
      voiceWorkers:workers, chatId:s.chatId, threadId:s.threadId, jobKey:'orchestra:voice', projectKey:'_root', agentId:fastConfig.agent,
      workdir:getProjectDir('_root'), convId:null } });
    voiceDialog.record(text, answer.text);
    return answer;
  }),
  guard: () => {
    if (!orchestra.enabled()) throw Object.assign(new Error(t('Enable /orchestrator on first.')), { status: 409 });
    if (privacy.leaderPrivate(state.orchestra.agent)) throw Object.assign(new Error(t('Voice is off in private orchestrator mode: speech goes through cloud services.')), { status: 403 });
  },
  instructions: () => liveInstructions({ style: orchestra.liveStyle() }),
}) : null;
if (live) process.once('exit', () => live.close());

// Interactive chat buttons of the Mini App: one registry, the approval provider decides through the same path as Telegram.
const chatActions = createChatActions({ providers: [approvalProvider({
  approvals: orchestra.approvals, decide: (id, approve) => orchestra.decideApproval(id, approve), enabled: () => orchestra.enabled() }),
proposalProvider({ list: () => orchestra.autonomy.proposals(), accept: id => orchestra.autonomy.accept(id), dismiss: id => orchestra.autonomy.dismiss(id),
  describe: proposalText, enabled: () => orchestra.enabled() })] });
const tmaApi = {
  actions: chatActions,
  channel,
  jarvis,
  replay: body => replay(body),
  interruptVoice:voiceQueue.interrupt,
  endCall:id => { warmAgy.endCall(id); orchestra.endCall(id); },
  get rtc() { return rtc; },
  live,
  voiceGeneration: () => orchestra.enabled() && state.orchestra.generation,
  voiceStream,
  orchestra: () => ({ ...orchestra.snapshot(), fish:Boolean(fish), fishStreet:Boolean(fish && validFishVoiceId(ENV.FISH_STREET_VOICE_ID?.trim())), rtc:Boolean(rtc), live:Boolean(live), serverSpeech: Boolean(voiceKeys.get('STT_API_KEY')) }),
  setPrivate({ project, private: on, cloud }) {
    if (!TRUSTED_OWNER) throw Object.assign(new Error('administrator only'), { status: 403 });
    if (typeof project !== 'string' || !listProjects().includes(project)) throw Object.assign(new Error('unknown project'), { status: 400 });
    if (on !== undefined) privacy.setPrivate(project, Boolean(on));
    if (cloud !== undefined) {
      if (!privacy.isPrivate(project)) throw Object.assign(new Error('project is not private'), { status: 400 });
      privacy.setCloudAccess(project, Boolean(cloud));
    }
    return tmaApi.snapshot();
  },
  privateKeysStatus() {
    if (!TRUSTED_OWNER) throw Object.assign(new Error('administrator only'), { status: 403 });
    return {
      ...vastKeyStore.status(),
      vastRunning: Boolean(state.vastSession && ['starting', 'ready'].includes(state.vastSession.phase)),
    };
  },
  updatePrivateKey(body) {
    if (!TRUSTED_OWNER) throw Object.assign(new Error('administrator only'), { status: 403 });
    const key = typeof body?.key === 'string' ? body.key : '';
    const action = body?.action === 'clear' ? 'clear' : body?.action === 'set' ? 'set' : '';
    if (!action) throw Object.assign(new Error('invalid_action'), { status: 400 });
    const vastRunning = () => Boolean(state.vastSession && ['starting', 'ready'].includes(state.vastSession.phase));
    if (action === 'set') {
      const value = typeof body?.value === 'string' ? body.value.trim() : '';
      const check = vastKeyStore.validate(key, value);
      if (!check.ok) throw Object.assign(new Error(check.reason), { status: 400 });
      try {
        const next = vastKeyStore.set(check.key, value);
        secretInput.clearActiveForKey(check.key);
        console.error(JSON.stringify({ event: 'vast_keys.updated', key: check.key, source: 'tma' }));
        return { ok: true, status: { ...next, vastRunning: vastRunning() } };
      } catch (err) {
        console.error(JSON.stringify({ event: 'vast_keys.save_failed', key: check.key, code: err?.code || 'EIO', source: 'tma' }));
        throw Object.assign(new Error('storage_error'), { status: 500 });
      }
    }
    if (!['VAST_API_KEY', 'HF_TOKEN'].includes(key)) throw Object.assign(new Error('unknown_key'), { status: 400 });
    try {
      const next = vastKeyStore.clear(key);
      secretInput.clearActiveForKey(key);
      console.error(JSON.stringify({ event: 'vast_keys.cleared', key, source: 'tma' }));
      return { ok: true, status: { ...next, vastRunning: vastRunning() } };
    } catch (err) {
      console.error(JSON.stringify({ event: 'vast_keys.clear_failed', key, code: err?.code || 'EIO', source: 'tma' }));
      throw Object.assign(new Error('storage_error'), { status: 500 });
    }
  },
  transcribe(req) {
    if (!orchestra.enabled()) throw Object.assign(new Error(t('The orchestrator is disabled')), { status: 403 });
    if (privacy.leaderPrivate(state.orchestra.agent)) throw Object.assign(new Error(t('Voice is off in private orchestrator mode: speech goes through cloud services.')), { status: 403 });
    return transcribeVoice(req);
  },
  setSoulMode: orchestra.setSoulMode,
  talk(body, claim, scope) {
    const ids = body.attachments;
    return orchestra.talk(body, claim, ids == null || (Array.isArray(ids) && !ids.length) ? undefined
      : text => attachmentTask(tmaAttachments.take(ids, scope), text));
  },
  snapshot() {
    const ctx = getCtx(OWNER_ID, 0);
    const agent = registry.get(ctx.agentId);
    const workdir = getCtxWorkdir(ctx);
    return {
      readiness: setupStatus(),
      project: ctx.projectKey,
      projectLabel: getProjectLabel(ctx.projectKey),
      projects: [{ key: '_root', label: getProjectLabel('_root') }, ...listProjects().map((key) => ({ key, label: key, private: privacy.isPrivate(key), granted: privacy.cloudAllowed(key) && privacy.isPrivate(key) }))],
      agent: { id: agent.id, name: agent.name, shortName: agent.shortName },
      agents: registry.list().map((a) => ({ id: a.id, name: a.name, shortName: a.shortName, available: Boolean(a.resolvedBin) })),
      convId: ctx.convId,
      model: ctx.models[agent.id] || '',
      branch: branchName(workdir),
      ...tmaRunInfo(ctx.projectKey, ctx.agentId, ctx.convId),
      queued: getQueue(getJobKey(ctx)).length,
    };
  },
  // The list without the archive (its size only), plus everything the "Now" screen shows: one request per refresh.
  sessions({ archive = false } = {}) {
    const ctx = getCtx(OWNER_ID, 0);
    const all = tmaSessions(), leader = activeJobs.get(LEADER_KEY);
    return { readiness:setupStatus(), sessions: archive ? all : all.filter(s => !s.archived), archived: all.filter(s => s.archived).length, now: tmaNow(all),
      leader: leader ? { since: leader.startedAt } : null, fish:Boolean(fish), fishStreet:Boolean(fish && validFishVoiceId(ENV.FISH_STREET_VOICE_ID?.trim())), orchestrator:orchestra.enabled(), update: updateChecker.banner(), current: { project: ctx.projectKey, agent: ctx.agentId, conv: ctx.convId } };
  },
  // The owner has opened a finished result: it no longer waits on the "Now" screen.
  seen(id) { return { ok: inbox.get(Number(id))?.kind === 'result' && inbox.done(Number(id)) }; },
  chats(projectKey, agentId) {
    const ctx = getCtx(OWNER_ID, 0);
    const project = projectKey && (projectKey === '_root' || listProjects().includes(projectKey)) ? projectKey : ctx.projectKey;
    const agent = agentId && registry.get(agentId) ? agentId : ctx.agentId;
    return tmaListChats(project, agent);
  },
  transcript(convId, projectKey, agentId, jobParam) {
    const ctx = getCtx(OWNER_ID, 0);
    const project = projectKey || ctx.projectKey;
    const agent = agentId && registry.get(agentId) ? agentId : ctx.agentId;
    const jobId = /^\d{1,20}$/.test(String(jobParam ?? '')) ? Number(jobParam) : null;
    // A session without a conversation id yet is addressed by its job; the id appears once the CLI reports it.
    const live = liveTranscript.find({ jobId: convId ? null : jobId, conv: convId || null });
    const job = jobId != null && !convId ? tmaJobs().find((j) => j.jobId === jobId && j.project === project && j.agent === agent) : null;
    const id = [convId, live?.conv, job?.conv].find((c) => c && /^[\w.-]{1,80}$/.test(c)) || null;
    const all = mergeLive(id ? loadTranscript(id, DATA_DIR, false) : [], live);
    const sameCtx = project === ctx.projectKey && agent === ctx.agentId;
    return {
      convId: id,
      jobId: live ? live.jobId : null,
      total: all.length,
      entries: all.slice(-300).map((e) => ({ role: e.role, text: e.text, ts: e.ts || '' })),
      ...(job ? { running: true, runningSince: job.startedAt, action: job.action, queue: [] } : tmaRunInfo(project, agent, id)),
      queued: sameCtx ? getQueue(getJobKey(ctx)).length : 0,
    };
  },
  branches(projectKey) {
    const ctx = getCtx(OWNER_ID, 0);
    const project = projectKey && (projectKey === '_root' || listProjects().includes(projectKey)) ? projectKey : ctx.projectKey;
    const base = getProjectDir(project);
    const trees = worktreeList(base);
    if (!trees.length) return { git: false, project, current: '', branches: [] };
    const saved = state.workspaceDirs[`${ctx.key}:${project}`];
    const selected = registeredWorktree(base, saved) || base;
    const current = branchName(selected);
    const open = new Set(trees.map((t) => t.branch));
    const auto = AUTO_TOPIC_BRANCH;
    const branches = localBranches(base).filter((name) => name === current || !auto.test(name)).slice(0, 100)
      .map((name) => ({ name, current: name === current, open: open.has(name) }));
    if (!branches.some((b) => b.current) && current && !current.startsWith('detached')) branches.unshift({ name: current, current: true, open: true });
    return { git: true, project, current, branches };
  },
  async checkout({ project, branch, create }) {
    if (typeof branch !== 'string' || !branch) throw Object.assign(new Error('branch required'), { status: 400 });
    if (project !== undefined) tmaApi.select({ project });
    const ctx = getCtx(OWNER_ID, 0);
    const base = getProjectDir(ctx.projectKey);
    try {
      const before = new Set(worktreeList(base).map((tree) => tree.dir));
      const dir = await openBranch(ctx, branch, Boolean(create));
      setCtxWorkdir(ctx, dir, !before.has(dir));
      setCtxConv(getCtx(OWNER_ID, 0), null); // agent sessions are bound to the working directory
    } catch (err) {
      throw Object.assign(new Error(err.message), { status: 400 });
    }
    return tmaApi.snapshot();
  },
  attach(file, scope) { return tmaAttachments.save(file, scope); },
  discardAttachments(ids, scope) { tmaAttachments.discard(Array.isArray(ids) ? ids.slice(0, 40) : [], scope); return { ok: true }; },
  async send(text, target, attachments) {
    const files = Array.isArray(attachments) && attachments.length ? tmaAttachments.take(attachments) : [];
    if (target && typeof target === 'object') tmaApi.select({ project: target.project, agent: target.agent, conv: target.conv || undefined, newChat: !target.conv && undefined });
    const ctx = getCtx(OWNER_ID, 0);
    const media = files.length ? attachmentTask(files, text) : { prompt: text, displayTitle: text };
    const word = ownerWord(null, String(text || ''), 'app');
    const result = await enqueueTask(ctx, { ...media, ...(word ? { ownerWords: [word] } : {}), isForumChat: false, quiet: true });
    return { ok: true, queued: Boolean(result?.queued), taskId: result?.taskId ?? null };
  },
  queueAction({ id, action }) {
    const taskId = Number(id);
    const found = Number.isFinite(taskId) ? findQueuedTaskById(taskId) : null;
    if (!found) throw Object.assign(new Error(t('The message was already handled or cancelled')), { status: 409 });
    if (action === 'cancel') {
      found.q.splice(found.idx, 1);
      cancelTelegramVoice(found.task);
      reportDropped([found.task], 'unqueued');
      persistJob(found.jobKey);
      return { ok: true, result: 'cancelled' };
    }
    if (action === 'steer') {
      const outcome = triggerSteer(found.jobKey, found.task);
      if (!outcome) throw Object.assign(new Error(t('The agent has already become free')), { status: 409 });
      return { ok: true, result: outcome === 'injected' ? 'injected' : 'steered' };
    }
    if (action === 'parallel') {
      const task = found.q.splice(found.idx, 1)[0];
      persistJob(found.jobKey);
      runNextTask({
        ...task,
        jobKey: `par:${task.chatId}:${task.threadId}:${task.id}`,
        explicitConvId: null,
        parallelInTopic: true,
        preserveMainConv: true,
        replyToMsgId: task.userMsgId || task.replyToMsgId || null,
      }).catch((err) => console.error('parallel runNextTask error:', err));
      return { ok: true, result: 'parallel' };
    }
    throw Object.assign(new Error('unknown action'), { status: 400 });
  },
  stop(target) {
    const job = target ? tmaFindJob(target.project, target.agent, target.conv || null) : null;
    if (!job) return { ok: true, stopped: 0 };
    return { ok: true, stopped: stopJob(job.jobKey, true) ? 1 : 0 };
  },
  select({ project, agent, conv, newChat }) {
    if (project !== undefined) {
      if (project !== '_root' && !listProjects().includes(project)) throw Object.assign(new Error('unknown project'), { status: 400 });
      setCtxProject(getCtx(OWNER_ID, 0), project);
    }
    if (agent !== undefined) {
      if (!registry.get(agent)) throw Object.assign(new Error('unknown agent'), { status: 400 });
      setCtxAgent(getCtx(OWNER_ID, 0), agent);
    }
    const fresh = getCtx(OWNER_ID, 0);
    if (newChat) setCtxConv(fresh, null);
    else if (typeof conv === 'string' && /^[\w.-]{1,80}$/.test(conv)) setCtxConv(fresh, conv);
    return tmaApi.snapshot();
  },
};

let botProfile;
function voiceButton(chatId) {
  return voiceLink({ url:TMA_URL, owner:OWNER_ID, chatId, bot:botProfile, shortName:ENV.TMA_SHORT_NAME });
}
function sendVoiceLaunch() {
  return tgSend(OWNER_ID, 0, t('Open the conversation with the orchestrator. The microphone is turned on manually.'), {
    reply_markup:{ inline_keyboard:[[voiceButton(OWNER_ID)]] },
  });
}
// Self-hosted update notice: one anonymous read of the public releases API per day; off with ORBIT_UPDATE_CHECK=off.
const updateCfg = updateCheckConfig(ENV);
const updateChecker = createUpdateChecker({
  current: readLocalVersion(), repo: updateCfg.repo, enabled: updateCfg.enabled && (!WORKER_MODE || ADMIN_MODE),
  store: (state.update ||= {}), save: saveState,
  notify: async (r) => {
    const notes = trimNotes(r.notes);
    await tgSend(OWNER_ID, 0, [
      t('🆕 Orbit {version} is available (installed: {current}).', { version: escapeHtml(r.version), current: escapeHtml(readLocalVersion() || '?') }),
      notes && `\n${escapeHtml(notes)}`,
      `\n${t('Release notes')}: ${escapeHtml(r.url)}`,
      `\n${t('Update')}:\n<pre>git pull --ff-only &amp;&amp; npm ci\n# systemd: systemctl --user restart orbit\n# Docker: docker compose up -d --build</pre>`,
      t('Turn these notices off: ORBIT_UPDATE_CHECK=off in .env.'),
    ].filter(Boolean).join('\n'), { parse_mode: 'HTML', disable_web_page_preview: true });
  },
});
updateChecker.start();
// Claude Code CLI: daily version check, update at service start with rollback; off with ORBIT_CLI_UPDATE=off.
const cliUpdateMode = String(ENV.ORBIT_CLI_UPDATE || '').trim().toLowerCase();
createCliUpdater({
  bin: findBinary(ENV.CLAUDE_BIN || 'claude'), env: { ...ENV, PATH: SEARCH_PATH },
  enabled: cliUpdateMode !== 'off' && (!WORKER_MODE || ADMIN_MODE), install: cliUpdateMode !== 'notify',
  store: (state.cliUpdate ||= {}), save: saveState,
  notify: async ({ installed, latest, models, kind, failed }) => {
    const sent = await tgSend(OWNER_ID, 0, [
      t('⚙️ Claude Code {latest} is available (installed: {installed}).', { latest, installed }),
      models.length && t('New models: {models}.', { models: models.join(', ') }),
      failed ? t('The automatic update failed, the previous version keeps working.')
        : kind === 'native' ? t('It will be installed at the next service restart.') : t('Update it on the server the way it was installed.'),
    ].filter(Boolean).join('\n'));
    if (!sent) throw new Error('not delivered');
  },
}).start();
function startTma() {
  if (!TMA_URL) return;
  const refreshProfile = () => tg('getMe').then(me => { botProfile = me; }).catch(() => {});
  refreshProfile();
  setInterval(refreshProfile, 15 * 60_000).unref();
  const port = Number(ENV.TMA_PORT) || 8787;
  const server = createTmaServer({ botToken: BOT_TOKEN, ownerId: OWNER_ID, webDir: WEB_DIR, api: tmaApi });
  server.on('error', (err) => console.error('TMA server error:', err.message));
  const host = ENV.TMA_HOST || '127.0.0.1';
  server.listen(port, host, () => console.log(`TMA listening on ${host}:${port} → ${TMA_URL}`));
  // The gateway does not forward setChatMenuButton; in worker mode set the menu button once via the Bot API.
  if (!WORKER_MODE) {
    tg('setChatMenuButton', {
      chat_id: OWNER_ID,
      menu_button: { type: 'web_app', text: t('Chat'), web_app: { url: TMA_URL } },
    }).catch((err) => console.error('setChatMenuButton failed:', err.message));
  }
}

async function setupCommands() {
  try {
    await tg('setMyCommands', {
      commands: [
        { command: 'setup', description: t('First steps and setup in a private chat') },
        { command: 'menu', description: t('Main menu (project, agent, model)') },
        { command: 'now', description: t('Now: what needs you, what runs, what waits') },
        { command: 'jarvis', description: t('Siri and the action button (private chat only)') },
        { command: 'orchestrator', description: t('Orchestrator: on / off / timers / peers') },
        { command: 'o', description: t('Ask the orchestrator') },
        { command: 'memory', description: t('Goals, tasks and experience') },
        { command: 'card', description: t('Project card: what is live, branches, approvals, owner decisions') },
        ...(coreMetrics ? [{ command: 'feature_launch', description: t('Record a feature launch (private chat only)') }] : []),
        ...(channel ? [{ command: 'channel', description: t('Channel assistant: news cards, rewrite, publish') }] : []),
        { command: 'bg', description: t('Start a parallel chat right in this topic') },
        { command: 'parallel', description: t('Create a temporary topic for a separate branch') },
        { command: 'deltopic', description: t('Delete the current topic (history stays in /chats)') },
        { command: 'sync', description: t('Create topics for all projects (in a forum)') },
        { command: 'projects', description: t('Pick or create a project') },
        { command: 'branch', description: t('Pick a branch and worktree') },
        { command: 'worktree', description: t('New worktree: /worktree branch-name') },
        { command: 'agent', description: t('Switch the CLI agent') },
        { command: 'vast', description: t('Open model on Vast: /vast coder') },
        { command: 'private', description: t('Private projects and the private orchestrator') },
        { command: 'settings', description: t('Settings: voice and keys') },
        { command: 'model', description: t('Pick model and effort') },
        { command: 'chats', description: t('Project chats (including tmux/computer)') },
        { command: 'history', description: t('Message history of the current session') },
        { command: 'new', description: t('New chat in the current project/topic') },
        { command: 'diff', description: t('Git status and diff of the project') },
        { command: 'usage', description: t('Subscription usage, forecast and token statistics') },
        { command: 'steer', description: t('Interrupt the turn and send a new instruction') },
        { command: 'loop', description: t('Keep working toward the goal automatically: /loop <goal>') },
        { command: 'batch', description: t('Collect messages into one batch, then /go') },
        { command: 'stop', description: t('Stop the task and the loop in this chat') },
        { command: 'status', description: t('VPS and parallel tasks status') },
        { command: 'restart', description: t('What is left after a restart') },
      ],
    });
  } catch (err) {
    console.error('setMyCommands failed:', err.message);
  }
}

// Each update is its own interaction (ui-latency.mjs): updates are never awaited one after another, so a slow handler
// (STT, git, an agent start) cannot hold back the next tap; the interaction context gives its Telegram calls priority.
function onCallbackUpdate(cq, at) {
  runInteraction({ kind: 'callback', at, chatId: cq.message?.chat?.id },
    () => inLanguage(cq.from, () => handleCallback(cq))).catch((e) => console.error('callback err:', e));
}
function onMessageUpdate(msg, at) {
  runInteraction({ kind: 'message', at, chatId: msg.chat?.id },
    () => inLanguage(msg.from, () => handleMessage(msg))).catch((e) => console.error('message err:', e));
}
// The gateway stamps when it pulled the update from Telegram; accept only a sane, same-host timestamp.
function arrivedAt(stamp) {
  const now = Date.now();
  return Number.isFinite(stamp) && stamp <= now && now - stamp < 60_000 ? stamp : now;
}

async function pollLoop() {
  await setupCommands();
  const avail = registry.list().filter((a) => a.resolvedBin).map((a) => a.id).join(',');
  console.log(`Orbit started. Agents: ${avail || "none"}. Open /setup in private chat.`);

  let offset = 0;
  while (true) {
    try {
      const updates = await tg('getUpdates', {
        offset,
        timeout: 30,
        allowed_updates: ['message', 'callback_query'],
      });
      const receivedAt = Date.now();
      for (const u of updates) {
        offset = u.update_id + 1;
        if (u.callback_query) onCallbackUpdate(u.callback_query, receivedAt);
        else if (u.message) onMessageUpdate(u.message, receivedAt);
      }
    } catch (err) {
      console.error('poll error:', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

let drainSnapshot = [];
function drainReport() {
  return workerDrainSummary({ atDrain: drainSnapshot, activeNow: [...activeJobs.values()], starting: startingJobs.size,
    queued: [...queues.values()].reduce((sum, queue) => sum + queue.length, 0) });
}

function maybeFinishDrain() {
  if (!drainingForRestart || runningJobs > 0 || activeJobs.size > 0 || startingJobs.size > 0) return;
  // A message of the content topic is on its way: cut off now, nobody would know whether it arrived.
  if (content?.sending()) { setTimeout(maybeFinishDrain, 500); return; }
  stopOnboardingLogin();
  stopGitLogin();
  secretInput.close();
  for (const timer of loopTimers.values()) clearTimeout(timer);
  loopTimers.clear();
  if (WORKER_MODE && process.connected) {
    // Exit only after the report is flushed to the gateway (bounded wait); an immediate exit can drop it.
    try {
      process.send({ type: 'drained', summary: drainReport() }, () => process.exit(0));
      setTimeout(() => process.exit(0), 1000);
      return;
    } catch {}
  }
  process.exit(0);
}

// Restart does not wait for agents by default: active jobs stay persisted in state.jobs and resume
// in the same conversation right after restart (see recoverJobs), so waiting only delays everyone's
// replies. ORBIT_DRAIN_TIMEOUT_MS (legacy AGY_DRAIN_TIMEOUT_MS) > 0 lets jobs finish naturally for up to that long first.
const DRAIN_TIMEOUT_MS = (() => {
  const raw = Number(ENV.AGY_DRAIN_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 0;
})();
const DRAIN_NOTICE = t('🔄 The bot is restarting - your message is queued and will run right after the restart.');

async function forceFinishDrain() {
  if (!drainingForRestart) return;
  console.error(`Restart: interrupting ${activeJobs.size} active job(s); they resume after restart`);
  if (WORKER_MODE && process.connected) {
    try { process.send({ type: 'drainSummary', summary: drainReport() }); } catch {}
  }
  const notices = [...activeJobs.values()].map((job) => tgSend(job.task.chatId, job.task.threadId,
    t('🔄 Bot restart: the task was interrupted and will continue in this same chat right after the restart.'))
    .catch(() => null));
  await Promise.race([Promise.all(notices), new Promise((r) => setTimeout(r, 5000))]);
  if (content?.sending()) await Promise.race([content.settled(), new Promise((r) => setTimeout(r, 45_000))]);
  suspendForRestart();
}

function startDrainForRestart() {
  if (drainingForRestart) return;
  drainingForRestart = true;
  drainSnapshot = [...activeJobs.values()];
  for (const timer of loopTimers.values()) clearTimeout(timer);
  loopTimers.clear();
  if (batchesPending()) settleBatches(10_000).then(drainNow, drainNow);
  else drainNow();
}

function drainNow() {
  maybeFinishDrain();
  const interrupt = () => { forceFinishDrain().catch(() => suspendForRestart()); };
  if (DRAIN_TIMEOUT_MS === 0) interrupt();
  else setTimeout(interrupt, DRAIN_TIMEOUT_MS).unref();
}

function suspendForRestart() {
  warmAgy.shutdown();
  stopOnboardingLogin();
  stopGitLogin();
  secretInput.close();
  for (const job of activeJobs.values()) signalJob(job, 'SIGTERM');
  process.exit(0);
}
// A stop keeps what was being collected: it goes to the saved queue and runs after the start.
function stopNow() {
  if (!batchesPending()) return suspendForRestart();
  drainingForRestart = true;
  settleBatches(3000).then(suspendForRestart, suspendForRestart);
}
process.on('SIGTERM', stopNow);
process.on('SIGINT', stopNow);
process.on('SIGUSR1', startDrainForRestart);

if (WORKER_MODE) {
  // Only the gateway polls Telegram. Each worker receives updates for its own private chat.
  if (CLIENT) process.on('disconnect', stopNow);
  process.on('message', (message) => {
    if (handleGatewayResponse(message)) return;
    if (CLIENT && message?.type === 'readiness' && typeof message.nonce === 'string') {
      process.send({type:'readiness', nonce:message.nonce, status:setupStatus()});
      return;
    }
    if (ADMIN_MODE && message?.type === 'voiceSigningKey' && !voiceSigningKey) {
      voiceSigningKey = message.key;
      return;
    }
    if (message?.type === 'drain') {
      startDrainForRestart();
      return;
    }
    if (message?.type !== 'update') return;
    const update = message.update;
    if (update?.message?.from?.id === OWNER_ID && update.message.chat?.id != null &&
        (ADMIN_MODE || (update.message.chat?.type === 'private' && update.message.chat.id === OWNER_ID))) {
      onMessageUpdate(update.message, arrivedAt(message.at));
    } else if (update?.callback_query?.from?.id === OWNER_ID &&
        update.callback_query.message?.chat?.id != null &&
        (ADMIN_MODE || (update.callback_query.message.chat.type === 'private' && update.callback_query.message.chat.id === OWNER_ID))) {
      onCallbackUpdate(update.callback_query, arrivedAt(message.at));
    }
  });
  recoverJobs();
  startupTopicCleanup();
  if (TRUSTED_OWNER) { vastCoordinator.resume(); vastIdle.start(); }
  secretInput.onBoot();
  if (ADMIN_MODE) startTma();
} else {
  recoverJobs();
  startupTopicCleanup();
  if (TRUSTED_OWNER) { vastCoordinator.resume(); vastIdle.start(); }
  secretInput.onBoot();
  startTma();
  pollLoop();
}
