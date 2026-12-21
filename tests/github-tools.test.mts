import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as validate from '../tools/naru-lib/validate.mjs';
import { runGit, validateGitInput } from '../tools/naru-lib/git.mjs';
import {
  parseReference,
  pullSnapshot,
  pullManifest,
  pullFilesAtHead,
  pullFileBatchesAtManifest,
  fetchSourceAtSha,
  snapshotId,
  digestSnapshot,
  digestEvidence,
  digestRawFileBatch,
  digestRecoveryBatch,
  digestRecoveredContent,
  hashString,
  digestFeedbackPage,
} from '../tools/naru-lib/github.mjs';
import type {
  EvidencePageMetrics,
  FeedbackKind,
  FileEvidenceSummary,
  NormalizedFeedback,
  NormalizedPullFile,
  NormalizedPullMetadata,
  PullIdentity,
} from '../tools/naru-lib/github.mjs';
import { collectReviewEvidence } from '../tools/naru-lib/review-evidence.mjs';
import { assessReview } from '../tools/naru-lib/automatic-review.mjs';
import { parseReviewRoute } from '../tools/naru-lib/review-inference.mjs';
import { postReview as postReviewImpl, validateReviewPayload } from '../tools/naru-lib/review.mjs';
import { publishReview, reconcileReview } from '../tools/naru-lib/review-publish.mjs';
import type {
  CoverageLedgerEntry,
  ReviewFinding,
  ReviewPayloadV4,
  SubmissionMode,
  SubmissionPolicy,
} from '../tools/naru-lib/review.mjs';
import type { ProcessResult, Spawn, SpawnOptions } from '../tools/naru-lib/transport.mjs';
import gitReadTool from '../tools/naru-git-read.js';
import githubReadTool from '../tools/naru-github-read.js';
import githubPostReviewTool from '../tools/naru-github-post-review.js';
const NON_POSTING_AGENTS = Object.freeze([
  'naru-reader',
  'naru-runner',
  'naru-writer',
  'naru-reader-sol',
  'naru-writer-sol',
  'naru-minion-implement',
  'naru-minion-judge',
]);

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const HEAD_OWNER = 'owner';
const HEAD_REPO = 'repo';

type JsonObject = Record<string, unknown>;

interface RawPullFile extends NormalizedPullFile {
  filename: string;
  status: string;
  sha: string;
  additions: number;
  deletions: number;
  changes: number;
  patch_oversized: boolean;
}

interface PullMetadataFixture extends NormalizedPullMetadata {
  number: number;
  head: { sha: string; ref: string; repo: { name: string; owner: { login: string } } };
  base: { sha: string; ref: string; repo: { name: string; owner: { login: string } } };
  changed_files: number;
}

interface SpawnCall {
  argv: string[];
  options: SpawnOptions;
}

type SpawnReply = ProcessResult | ((argv: string[], options: SpawnOptions) => ProcessResult | Promise<ProcessResult>);
interface SpawnHandler {
  match(argv: string[], options: SpawnOptions): boolean;
  reply: SpawnReply;
}

interface TestFinding {
  body: string;
  priority: string;
  severity: string;
  confidence: string;
  path?: string;
  line?: number;
  side?: string;
}

interface TestCoverageEntry {
  path: string;
  status: string;
  evidence: string;
  note?: string;
}

interface TestReviewPayload {
  schemaVersion: number;
  target: { owner: string; repo: string; pullNumber: number; number?: number };
  snapshot: {
    id: string;
    snapshotId?: string;
    baseSha: string;
    diffBaseSha: string;
    headSha: string;
    feedbackDigest: string;
    evidenceDigest: string;
    warnings: string[];
    [key: string]: unknown;
  };
  coverage: {
    ledger: TestCoverageEntry[];
    fileBatches: Array<{ paths: string[]; batchDigest: string }>;
    recoveryBatches: Array<{ paths: string[]; recoveryBatchDigest: string }>;
    feedbackPages: Array<{ kind: FeedbackKind; page: number; pageDigest: string }>;
    feedbackAcknowledged: boolean;
    feedbackDigest: string;
    complete?: boolean;
    [key: string]: unknown;
  };
  submissionMode: string;
  summary: string;
  submissionPolicy: string;
  reviewProfile: string;
  outputMode: string;
  objectiveAssessment: { source: string; status: string; confidence: string; summary: string; rationale: string };
  conclusion: string;
  findings: TestFinding[];
  supersedes?: { reviewId: number; digest: string };
  [key: string]: unknown;
}

interface TestReviewInput {
  reviewResult: TestReviewPayload;
  [key: string]: unknown;
}

interface PostedReview {
  event: string;
  commit_id: string;
  body: string;
  comments: unknown[];
}

interface TestPostData {
  posted: boolean;
  reason: string;
  event: string;
  evidencePosture: string;
  submissionPolicy: string;
  limitations: string[];
  recovered: unknown;
  commentsPosted: number;
  droppedComments: Array<Record<string, unknown>>;
  droppedFindings: Array<{ reason: string; suppressedFromPosting?: boolean; retainedForDecision?: boolean; eligibleBlocker?: boolean }>;
  objectiveAssessment: { source: string; status: string; confidence: string; summary: string; rationale: string };
  derivedConclusion: string;
  droppedBlocker: boolean;
  [key: string]: unknown;
}

interface TestPostResult {
  ok: boolean;
  error: string;
  data: TestPostData;
  postAttempted: boolean;
  correctable: boolean;
  outcomeUnknown: boolean;
}

interface JsonSchemaNode {
  type?: string;
  description: string;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  uniqueItems?: boolean;
  required?: string[];
  additionalProperties?: boolean;
  enum?: unknown[];
  oneOf?: unknown;
  properties: Record<string, JsonSchemaNode>;
  items: JsonSchemaNode;
}

async function postReview(
  input: unknown,
  context?: Parameters<typeof postReviewImpl>[1],
  options?: Parameters<typeof postReviewImpl>[2],
): Promise<TestPostResult> {
  const result = await postReviewImpl(input, context, options);
  return result as unknown as TestPostResult;
}

function response(value: unknown, ok = true): ProcessResult {
  return {
    ok,
    code: ok ? 0 : 1,
    stdout: typeof value === 'string' ? value : JSON.stringify(value),
    stderr: ok ? '' : String(value),
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

function parsePostedReview(options: SpawnOptions): PostedReview {
  if (typeof options.input !== 'string') throw new Error('expected POST input');
  return JSON.parse(options.input) as PostedReview;
}

function reviewMarker(body: string): string {
  const marker = body.match(/^<!-- naru-review:[^>]+-->/)?.[0];
  assert.ok(marker);
  return marker;
}

function markerDigest(marker: string): string {
  const digest = marker.match(/digest=([0-9a-f]{64})/)?.[1];
  assert.ok(digest);
  return digest;
}

function fakeSpawn(handlers: SpawnHandler[]): { spawn: Spawn; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  const spawn: Spawn = async (argv, options = {}) => {
    calls.push({ argv, options });
    const handler = handlers.find((candidate) => candidate.match(argv, options));
    if (!handler) throw new Error(`unexpected spawn: ${argv.join(' ')}`);
    return typeof handler.reply === 'function' ? handler.reply(argv, options) : handler.reply;
  };
  return { spawn, calls };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function has(argv: string[], value: string): boolean {
  return argv.some((item) => item.includes(value));
}

function pullMeta(
  head = HEAD,
  base = BASE,
  changedFiles = 1,
  number = 42,
  overrides: { title?: string; body?: string; state?: string; draft?: unknown; author?: string; headOwner?: string; headRepo?: string } = {},
): PullMetadataFixture {
  return {
    number,
    title: overrides.title ?? 'Safe change',
    body: overrides.body ?? 'Description',
    state: overrides.state ?? 'open',
    draft: Object.hasOwn(overrides, 'draft') ? overrides.draft as boolean : false,
    html_url: `https://github.com/owner/repo/pull/${number}`,
    user: { login: overrides.author ?? 'author' },
    head: { sha: head, ref: 'feature', repo: { name: overrides.headRepo ?? HEAD_REPO, owner: { login: overrides.headOwner ?? HEAD_OWNER } } },
    base: { sha: base, ref: 'main', repo: { name: 'repo', owner: { login: 'owner' } } },
    changed_files: changedFiles,
  };
}

function changedFile(filename = 'src/index.js', patch: string | undefined = '@@ -1,1 +1,1 @@\n-old\n+new'): RawPullFile {
  return {
    filename,
    status: 'modified',
    sha: 'c'.repeat(40),
    additions: 1,
    deletions: 1,
    changes: 2,
    patch,
    patch_oversized: false,
  };
}

function denseContextFile(filename: string, lines: number): RawPullFile {
  return {
    ...changedFile(filename, `@@ -1,${lines} +1,${lines} @@\n${' x\n'.repeat(lines)}`),
    additions: 0,
    deletions: 0,
    changes: 0,
  };
}

function evidenceFile(file: RawPullFile): FileEvidenceSummary {
  const missing = typeof file.patch !== 'string' || file.patch.length === 0;
  const redacted = !validate.isSafeRelativePath(file.filename)
    || (file.previous_filename !== undefined && !validate.isSafeRelativePath(file.previous_filename));
  return {
    filename: file.filename,
    previousFilename: file.previous_filename ?? null,
    status: file.status,
    sha: file.sha,
    additions: file.additions,
    deletions: file.deletions,
    changes: file.changes,
    patchAvailable: !missing && !redacted,
    patchTruncated: false,
    patchRedacted: redacted,
    patchBytes: typeof file.patch === 'string' ? Buffer.byteLength(file.patch) : 0,
    lineMap: { left: [], right: [], hunks: [] },
    bytesUsed: typeof file.patch === 'string' ? Buffer.byteLength(file.patch) : 0,
    patch: missing || redacted ? undefined : file.patch,
    patchEvidence: redacted
      ? { status: 'unavailable', reason: 'redacted-path', retention: 'none', validation: { structural: false, metadata: false } }
      : missing
        ? { status: 'unavailable', reason: 'missing-patch', retention: 'none', validation: { structural: false, metadata: false } }
        : { status: 'complete', reason: 'complete', retention: 'full', validation: { structural: true, metadata: true } },
  };
}

function coverageLedger(
  files: RawPullFile[],
  limited = false,
  limitation = 'review coverage is incomplete',
): TestCoverageEntry[] {
  return files.map((file, index) => {
    const patchComplete = typeof file.patch === 'string'
      && validate.isSafeRelativePath(file.filename)
      && (file.previous_filename === undefined || validate.isSafeRelativePath(file.previous_filename));
    const recovered = !patchComplete && !file.filename.endsWith('.png')
      && ['added', 'removed', 'modified', 'renamed'].includes(file.status);
    const blocked = (!patchComplete && !recovered) || (limited && index === 0);
    return {
      path: file.filename,
      status: blocked ? 'blocked' : 'reviewed',
      evidence: blocked ? 'none' : recovered ? 'recovered-patch' : 'current-patch',
      ...(blocked ? { note: !patchComplete ? 'patch evidence is unavailable' : limitation } : {}),
    };
  });
}
function provenance(
  identity: PullIdentity,
  files: RawPullFile[],
  reviews: NormalizedFeedback[],
  reviewComments: NormalizedFeedback[],
  issueComments: NormalizedFeedback[],
) {
  const fileBatches: Array<{ paths: string[]; batchDigest: string }> = [];
  const recoveryBatches: Array<{ paths: string[]; recoveryBatchDigest: string }> = [];
  for (let index = 0; index < files.length; index += 100) {
    const chunk = files.slice(index, index + 100);
    const paths = chunk.map(file => file.filename);
    fileBatches.push({ paths, batchDigest: digestRawFileBatch(identity, paths, chunk) });
    const summaries = chunk.map(evidenceFile);
    for (const summary of summaries) {
      if (summary.patchEvidence.reason !== 'missing-patch') continue;
      const raw = chunk.find(file => file.filename === summary.filename)!;
      const basePath = raw.status === 'added' ? null : raw.status === 'renamed' ? raw.previous_filename ?? null : raw.filename;
      const headPath = raw.status === 'removed' ? null : raw.filename;
      if (raw.filename.endsWith('.png')) {
        summary.recoveryEvidence = {
          status: 'unavailable', reason: 'binary-or-invalid-utf8',
          base: { path: basePath, bytes: 0, digest: null, absent: basePath === null },
          head: { path: headPath, bytes: 0, digest: null, absent: headPath === null },
        };
      } else {
        const sides = {
          base: { path: basePath, bytes: basePath === null ? 0 : 4, digest: basePath === null ? null : hashString('old\n'), absent: basePath === null },
          head: { path: headPath, bytes: headPath === null ? 0 : 4, digest: headPath === null ? null : hashString('new\n'), absent: headPath === null },
        };
        summary.recoveryEvidence = {
          status: 'complete', reason: 'complete', ...sides,
          contentDigest: digestRecoveredContent(identity, raw.filename, raw.status, sides),
        };
      }
    }
    recoveryBatches.push({ paths, recoveryBatchDigest: digestRecoveryBatch(identity, paths, summaries) });
  }
  const normalize = (item: NormalizedFeedback) => ({
    id: item.id, state: item.state, commitId: item.commit_id, body: item.body ?? '', author: item.user?.login,
    path: item.path, line: item.line, side: item.side, updatedAt: item.updated_at ?? item.submitted_at,
    url: item.html_url ?? item.url,
  });
  const feedbackPages: Array<{ kind: FeedbackKind; page: number; pageDigest: string }> = [];
  const feedbackSets: Array<[FeedbackKind, NormalizedFeedback[]]> = [
    ['reviews', reviews],
    ['review-comments', reviewComments],
    ['issue-comments', issueComments],
  ];
  for (const [kind, items] of feedbackSets) {
    for (let index = 0; index < items.length; index += 100) {
      const page = index / 100 + 1;
      feedbackPages.push({ kind, page, pageDigest: digestFeedbackPage(identity, kind, page, items.slice(index, index + 100).map(normalize)) });
    }
  }
  return { fileBatches, recoveryBatches, feedbackPages };
}
function fixtureIdentity(
  head: string,
  files: RawPullFile[],
  { base = BASE, reviews = [], reviewComments = [], issueComments = [] }: {
    base?: string;
    reviews?: NormalizedFeedback[];
    reviewComments?: NormalizedFeedback[];
    issueComments?: NormalizedFeedback[];
  } = {},
): PullIdentity {
  const meta = pullMeta(head, base, files.length);
  return {
    owner: 'owner', repo: 'repo', number: 42, baseSha: base, diffBaseSha: base, headOwner: HEAD_OWNER, headRepo: HEAD_REPO, headSha: head,
    snapshotId: snapshotId('owner', 'repo', 42, head, base, files, base, HEAD_OWNER, HEAD_REPO),
    feedbackDigest: digestSnapshot(meta, files, reviews, reviewComments, issueComments, base, HEAD_OWNER, HEAD_REPO),
    evidenceDigest: digestEvidence(head, base, files.map(evidenceFile), base, HEAD_OWNER, HEAD_REPO),
  };
}

interface SnapshotFixtureOptions {
  number?: number;
  meta?: unknown;
  files?: RawPullFile[];
  reviews?: NormalizedFeedback[];
  reviewComments?: NormalizedFeedback[];
  issueComments?: NormalizedFeedback[];
  metadataReply?: SpawnReply;
  actor?: string | undefined;
}

function requiredAt<T>(values: readonly T[], index: number, label = 'array item'): T {
  const value = values[index];
  if (value === undefined) throw new Error(`${label} is unavailable`);
  return value;
}

function requiredProperty<T>(properties: Record<string, T>, name: string): T {
  const value = properties[name];
  if (value === undefined) throw new Error(`property ${name} is unavailable`);
  return value;
}

function argumentAfter(argv: string[], flag: string): string {
  const index = argv.indexOf(flag);
  if (index < 0) throw new Error(`${flag} argument is unavailable`);
  return requiredAt(argv, index + 1, `${flag} value`);
}

function snapshotHandlers({
  number = 42,
  meta = pullMeta(),
  files = [changedFile()],
  reviews = [],
  reviewComments = [],
  issueComments = [],
  metadataReply,
  actor = 'viewer',
}: SnapshotFixtureOptions = {}): SpawnHandler[] {
  const requestedPage = (argv: string[]) => {
    const endpoint = argv.find(value => typeof value === 'string' && /[?&]per_page=\d+&page=\d+/.test(value));
    const page = endpoint?.match(/[?&]page=(\d+)/)?.[1];
    const pageSize = endpoint?.match(/[?&]per_page=(\d+)/)?.[1];
    return page === undefined || pageSize === undefined ? undefined : { page: Number(page), pageSize: Number(pageSize) };
  };
  const pageItems = <T,>(items: T[], request: { page: number; pageSize: number } | undefined): T[] => request === undefined
    ? items : items.slice((request.page - 1) * request.pageSize, request.page * request.pageSize);
  const feedbackReply = (items: NormalizedFeedback[]) => (argv: string[]) => {
    const page = requestedPage(argv);
    return page === undefined ? response([items]) : response(pageItems(items, page));
  };
  return [
    { match: (argv) => argv[3] === 'GET' && argv[4] === 'user', reply: response({ login: actor }) },
    { match: (argv) => argv[3] === 'GET' && has(argv, '/compare/'), reply: (argv) => {
      const comparison = argv.find(item => item.includes('/compare/'))?.match(/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})/);
      const headOwner = (meta as PullMetadataFixture).head.repo.owner.login;
      const binding = headOwner.toLowerCase() === 'owner'
        ? `${comparison?.[1]}...${comparison?.[2]}`
        : `${comparison?.[1]}...${headOwner}:${comparison?.[2]}`;
      return response({
        url: `https://api.github.com/repos/owner/repo/compare/${binding}`,
        permalink_url: `https://github.com/owner/repo/compare/${binding}`,
        merge_base_commit: { sha: comparison?.[1] },
        base_commit: { sha: comparison?.[1] },
        commits: [{ sha: comparison?.[2] }],
      });
    } },
    { match: (argv) => argv[3] === 'GET' && has(argv, '/commits/'), reply: (argv) => {
      const sha = argv.at(-1)?.match(/\/commits\/([0-9a-f]{40})/)?.[1];
      return response({ sha });
    } },
    {
      match: (argv) => argv[3] === 'GET' && has(argv, `pulls/${number}`) && !has(argv, '/files') && !has(argv, '/reviews') && !has(argv, '/comments'),
      reply: metadataReply ?? response(meta),
    },
    { match: (argv) => argv[3] === 'GET' && has(argv, `pulls/${number}/files`), reply: (argv) => {
      const jqIndex = argv.indexOf('--jq');
      if (jqIndex === -1) return response([files]);
      const jq = requiredAt(argv, jqIndex + 1, '--jq value');
      const page = requestedPage(argv);
      const sourceFiles = pageItems(files, page);
      const projected = jq.includes('.filename as $filename')
        ? sourceFiles.filter(file => jq.includes(JSON.stringify(file.filename)))
        : sourceFiles;
      if (jq.includes('patch_base64')) {
        return response(projected.map(file => {
          const patch = typeof file.patch === 'string' ? file.patch : null;
          const patchBytes = patch === null ? 0 : Buffer.byteLength(patch);
          return {
            filename: file.filename,
            previous_filename: file.previous_filename,
            status: file.status,
            sha: file.sha,
            additions: file.additions,
            deletions: file.deletions,
            changes: file.changes,
            patch_bytes: patchBytes,
            patch_oversized: patchBytes > 1024 * 1024,
            patch_base64: patchBytes <= 1024 * 1024 && patch !== null ? Buffer.from(patch).toString('base64') : null,
          };
        }));
      }
      return response(projected.map(file => ({
        filename: file.filename,
        previous_filename: file.previous_filename,
        status: file.status,
        sha: file.sha,
        additions: file.additions,
        deletions: file.deletions,
        changes: file.changes,
        ...(jq.includes(',patch}') ? { patch: file.patch } : {}),
      })));
    } },
    { match: (argv) => argv[3] === 'GET' && has(argv, '/contents/'), reply: (argv) => {
      const endpoint = argv.at(-1) ?? '';
      const ref = endpoint.match(/[?&]ref=([0-9a-f]{40})/)?.[1];
      const encodedPath = endpoint.match(/\/contents\/(.+)\?ref=/)?.[1] ?? '';
      const path = encodedPath.split('/').map(decodeURIComponent).join('/');
      const file = files.find(item => item.filename === path || item.previous_filename === path);
      const absent = !file || (ref === (meta as PullMetadataFixture).base.sha && file.status === 'added')
        || (ref === (meta as PullMetadataFixture).head.sha && file.status === 'removed');
      if (absent) return response({ message: 'Not Found', status: '404' }, false);
      const content = file.filename.endsWith('.png') ? Buffer.from([0xff]) : Buffer.from(ref === (meta as PullMetadataFixture).head.sha ? 'new\n' : 'old\n');
      return response({ encoding: 'base64', size: content.length, content: content.toString('base64') });
    } },
    { match: (argv) => argv[3] === 'GET' && has(argv, `pulls/${number}/reviews`), reply: feedbackReply(reviews) },
    { match: (argv) => argv[3] === 'GET' && has(argv, `pulls/${number}/comments`), reply: feedbackReply(reviewComments) },
    { match: (argv) => argv[3] === 'GET' && has(argv, `issues/${number}/comments`), reply: feedbackReply(issueComments) },
  ];
}

interface ReviewInputOptions {
  number?: number;
  head?: string;
  base?: string;
  headOwner?: string;
  headRepo?: string;
  files?: RawPullFile[];
  reviews?: NormalizedFeedback[];
  reviewComments?: NormalizedFeedback[];
  issueComments?: NormalizedFeedback[];
  status?: string;
  degraded?: boolean;
  snapshotComplete?: boolean;
  comments?: TestFinding[];
  body?: string;
  metaOverrides?: Parameters<typeof pullMeta>[4];
}

function reviewInput({
  number = 42,
  head = HEAD,
  base = BASE,
  headOwner = HEAD_OWNER,
  headRepo = HEAD_REPO,
  files = [changedFile()],
  reviews = [],
  reviewComments = [],
  issueComments = [],
  status = 'complete',
  degraded = false,
  snapshotComplete = true,
  comments,
  body = '## Verdict\n\nNo actionable findings.',
  metaOverrides = {},
}: ReviewInputOptions = {}): TestReviewInput {
  const meta = pullMeta(head, base, files.length, number, { ...metaOverrides, headOwner, headRepo });
  const feedbackDigest = digestSnapshot(meta, files, reviews, reviewComments, issueComments, base, headOwner, headRepo);
  const identity = { owner: 'owner', repo: 'repo', number, baseSha: base, diffBaseSha: base, headOwner, headRepo, headSha: head,
    snapshotId: snapshotId('owner', 'repo', number, head, base, files, base, headOwner, headRepo), feedbackDigest,
    evidenceDigest: digestEvidence(head, base, files.map(evidenceFile), base, headOwner, headRepo) };
  const limited = status !== 'complete' || degraded || snapshotComplete === false
    || files.some(file => typeof file.patch !== 'string' && file.filename.endsWith('.png'));
  return {
    reviewResult: {
      schemaVersion: 5,
      target: { owner: 'owner', repo: 'repo', pullNumber: number },
      snapshot: {
        id: identity.snapshotId,
        baseSha: base,
        diffBaseSha: base,
        headOwner,
        headRepo,
        headSha: head,
        feedbackDigest,
        evidenceDigest: identity.evidenceDigest,
        warnings: [],
      },
      coverage: {
        ledger: coverageLedger(files, limited),
        ...provenance(identity, files, reviews, reviewComments, issueComments),
        feedbackAcknowledged: true,
        feedbackDigest,
      },
      submissionMode: limited ? 'limited' : 'complete',
      summary: body,
      submissionPolicy: 'comment-only',
      reviewProfile: 'standard',
      outputMode: 'detailed',
      objectiveAssessment: { source: 'pull-request', status: 'unclear', confidence: 'Medium', summary: 'Objective is unclear.', rationale: 'Test fixture.' },
      conclusion: 'informational',
      findings: comments ?? [{
        path: 'src/index.js',
        line: 1,
        side: 'RIGHT',
        body: 'This changed line can fail.',
        priority: 'P1',
        severity: 'High',
        confidence: 'High',
      }],
    },
  };
}

interface FormalReviewInputOptions extends Omit<ReviewInputOptions, 'comments' | 'status' | 'degraded'> {
  posture?: SubmissionMode;
  limitations?: string[];
  snapshotWarnings?: string[];
  submissionPolicy?: string;
  conclusion?: string;
  findings?: TestFinding[] | undefined;
}

function reviewInputV3({
  number = 42,
  head = HEAD,
  base = BASE,
  headOwner = HEAD_OWNER,
  headRepo = HEAD_REPO,
  files = [changedFile()],
  reviews = [],
  reviewComments = [],
  issueComments = [],
  posture = 'complete',
  limitations = posture === 'complete' ? [] : ['Patch evidence is unavailable'],
  snapshotComplete = posture === 'complete',
  snapshotWarnings = [],
  submissionPolicy = 'comment-only',
  conclusion = 'informational',
  findings = [],
  body = '## Verdict\n\nReview findings are listed below.',
  metaOverrides = {},
}: FormalReviewInputOptions = {}): TestReviewInput {
  const meta = pullMeta(head, base, files.length, number, { ...metaOverrides, headOwner, headRepo });
  const feedbackDigest = digestSnapshot(meta, files, reviews, reviewComments, issueComments, base, headOwner, headRepo);
  const identity = { owner: 'owner', repo: 'repo', number, baseSha: base, diffBaseSha: base, headOwner, headRepo, headSha: head,
    snapshotId: snapshotId('owner', 'repo', number, head, base, files, base, headOwner, headRepo), feedbackDigest,
    evidenceDigest: digestEvidence(head, base, files.map(evidenceFile), base, headOwner, headRepo) };
  const limited = posture === 'limited' || snapshotComplete === false
    || files.some(file => typeof file.patch !== 'string' && file.filename.endsWith('.png'));
  return {
    reviewResult: {
      schemaVersion: 5,
      target: { owner: 'owner', repo: 'repo', pullNumber: number },
      snapshot: {
        id: identity.snapshotId,
        baseSha: base,
        diffBaseSha: base,
        headOwner,
        headRepo,
        headSha: head,
        feedbackDigest,
        evidenceDigest: identity.evidenceDigest,
        warnings: snapshotWarnings,
      },
      coverage: {
        ledger: coverageLedger(files, limited, limitations[0]),
        ...provenance(identity, files, reviews, reviewComments, issueComments),
        feedbackAcknowledged: true,
        feedbackDigest,
      },
      submissionMode: limited ? 'limited' : 'complete',
      summary: body,
      submissionPolicy,
      reviewProfile: 'standard',
      outputMode: 'detailed',
      objectiveAssessment: { source: 'pull-request', status: 'unclear', confidence: 'Medium', summary: 'Objective is unclear.', rationale: 'Test fixture.' },
      conclusion,
      findings,
    },
  };
}

function largeMatchingPatch(changes: number, targetBytes = 16 * 1024) {
  const deletions = Math.floor(changes / 2);
  const additions = changes - deletions;
  const context = 2;
  const lines = [`@@ -1,${deletions + context} +1,${additions + context} @@`];
  lines.push(` ${'context'.repeat(Math.max(1, Math.ceil(targetBytes / 7)))}`);
  for (let index = 0; index < deletions; index += 1) lines.push(`-old-${index}`);
  for (let index = 0; index < additions; index += 1) lines.push(`+new-${index}`);
  lines.push(' tail');
  return { patch: lines.join('\n'), additions, deletions };
}

const reviewJob = { owner: 'owner', repo: 'repo', number: 42, headSha: HEAD, baseSha: BASE };

test('independent passes cannot grant publication or approve gaps, and a challenged blocker reaches gh on the frozen head', async () => {
  const number = 823;
  const fake = fakeSpawn([
    ...snapshotHandlers({ number, meta: pullMeta(HEAD, BASE, 1, number) }),
    { match: argv => argv.includes('POST'), reply: (_, options) => response({ id: 823, user: { login: 'viewer' },
      state: 'CHANGES_REQUESTED', ...parsePostedReview(options) }) },
  ]);
  const input = await collectReviewEvidence({ ...reviewJob, number }, fake);
  const routes = ['deepseek-v4.1-flash', 'glm-5.3-flash'].map(name => parseReviewRoute({
    model: `opencode-go/${name}#high`, repositories: ['org/app'], subscriptionOnly: true, expiresAt: new Date(Date.now() + 60000).toISOString(),
  }));
  const clean = { complete: true, reviewedPaths: ['src/index.js'], feedbackAcknowledged: true, summary: 'Checked the change',
    objectiveAssessment: { source: 'pull-request', status: 'met', confidence: 'High', summary: 'Replace old', rationale: 'New is present' }, findings: [] };
  const blocked = { ...clean, findings: [{ path: 'src/index.js', priority: 'P1', severity: 'High', confidence: 'High', body: 'Specific trigger' }] };
  const answer = (value: unknown) => ({ text: JSON.stringify(value), sessionId: 'fixture' });
  const reply = (value: unknown, first = value, second = value) => ({ ...answer(value), children: [answer(first), answer(second)] });
  const noAck = reply({ ...clean, feedbackAcknowledged: false });
  const omitted = reply({ ...clean, feedbackAcknowledged: undefined });
  assert.equal((await assessReview(input, routes, 'formal', 'viewer', async () => omitted)).status, 'ready');
  const fenced = { ...noAck, text: '```json\n' + noAck.text + '\n```' };
  assert.equal((await assessReview(input, routes, 'formal', 'viewer', async () => fenced)).status, 'ready');
  assert.equal((await assessReview(input, routes, 'formal', 'viewer', async () => ({ ...fenced, text: fenced.text + '\nextra' }))).status, 'held');
  const feedback = await collectReviewEvidence(reviewJob, fakeSpawn(snapshotHandlers({ reviews: [{ id: 1, state: 'COMMENTED', body: 'Check this' }] })));
  assert.equal((await assessReview(feedback, routes, 'formal', 'viewer', async () => noAck)).status, 'held');
  assert.equal((await assessReview(feedback, routes, 'formal', 'viewer', async () => omitted)).status, 'held');
  assert.equal((await assessReview(feedback, routes, 'formal', 'viewer', async () => reply(clean))).status, 'ready');
  for (const bad of [{ reviewedPaths: [] }, { complete: false }, { feedbackAcknowledged: null }, { submissionPolicy: 'select-state' },
    { objectiveAssessment: { ...clean.objectiveAssessment, status: 'unclear' } }]) {
    const result = await assessReview(input, routes, 'formal', 'viewer', async () => reply(clean, clean, { ...clean, ...bad }));
    assert.equal(result.status, 'held');
  }
  for (const [mode, account] of [['private', 'viewer'], ['comments', 'viewer'], ['formal', 'AUTHOR']] as const) {
    assert.equal((await assessReview(input, routes, mode, account, async () => reply(clean))).status, 'private');
  }
  const minor = { ...blocked, findings: [{ ...blocked.findings[0], severity: 'Medium' }] };
  for (const final of [clean, blocked]) {
    const result = await assessReview(input, routes, 'formal', 'viewer', async () => reply(final, minor, clean));
    assert.equal(result.status, 'held');
  }
  for (const final of [{ complete: false }, clean, { ...blocked, findings: [{ ...blocked.findings[0], body: 'Unverified new claim' }] }, blocked]) {
    const calls: string[] = [];
    const result = await assessReview(input, routes, 'formal', 'viewer', async (route, prompt, team) => {
      calls.push(route.model);
      assert.ok(prompt.includes(input.evidence));
      assert.equal(prompt.includes('Specific trigger'), false);
      assert.deepEqual(team?.reviewers, routes);
      return reply(final, blocked, clean);
    });
    assert.deepEqual(calls, [routes[1]!.model]);
    if (final !== blocked) { assert.equal(result.status, 'held'); continue; }
    assert.equal(result.status, 'ready');
    const receipt = await publishReview(result.result.payload, 'viewer', async () => {}, fake.spawn);
    assert.equal(receipt.status, 'posted', JSON.stringify(receipt));
    const posted = parsePostedReview(fake.calls.at(-1)!.options);
    assert.equal(posted.event, 'REQUEST_CHANGES');
    assert.equal(posted.commit_id, HEAD);
  }
});

test('automated evidence binds every patch, recovery and feedback page to v5 without a checkout', async () => {
  const files = Array.from({ length: 101 }, (_, index) => changedFile(`src/${index}.js`));
  files[100] = { ...changedFile('moved.js'), status: 'renamed', previous_filename: 'old.js', patch: undefined };
  const reviews = [{ id: 1, state: 'COMMENTED', body: 'Prior review' }];
  const reviewComments = [{ id: 2, path: 'src/0.js', line: 1, side: 'RIGHT', body: 'Inline' }];
  const issueComments = Array.from({ length: 101 }, (_, id) => ({ id: id + 3, body: `Comment ${id}` }));
  const fixture = { files, reviews, reviewComments, issueComments, headOwner: 'fork', headRepo: 'other' };
  const gh = fakeSpawn(snapshotHandlers({ ...fixture, meta: pullMeta(HEAD, BASE, files.length, 42, fixture) }));
  const result = await collectReviewEvidence(reviewJob, gh);
  const expected = reviewInput(fixture).reviewResult;
  assert.deepEqual(result.snapshot, expected.snapshot);
  assert.deepEqual(result.coverage, expected.coverage);
  assert.deepEqual(result.target, { owner: 'owner', repo: 'repo', number: 42 });
  assert.equal(result.author, 'author');
  const input = JSON.parse(result.evidence);
  assert.deepEqual(input.objective, { title: 'Safe change', body: 'Description' });
  assert.deepEqual(input.files[99], { path: 'src/99.js', status: 'modified', patch: files[99]!.patch });
  assert.deepEqual(input.files[100], {
    path: 'moved.js', previousPath: 'old.js', status: 'renamed', recoveredContent: { base: 'old\n', head: 'new\n' },
  });
  assert.deepEqual(input.feedback, { reviews, 'review-comments': reviewComments, 'issue-comments': issueComments });
  for (const { argv } of gh.calls) assert.deepEqual(argv.slice(0, 4), ['gh', 'api', '--method', 'GET']);
});

test('automated evidence refuses stale, ineligible, incomplete or unsafe inputs', async () => {
  const cases: [SnapshotFixtureOptions, RegExp][] = [
    [{ meta: pullMeta('d'.repeat(40)) }, /does not match/],
    [{ meta: pullMeta(HEAD, 'e'.repeat(40)) }, /does not match/],
    [{ meta: { ...pullMeta(), state: 'closed' } }, /open, non-draft/],
    [{ meta: { ...pullMeta(), draft: true } }, /open, non-draft/],
    [{ meta: { ...pullMeta(), user: null } }, /incomplete/],
    [{ meta: { ...pullMeta(), body: 'a'.repeat(16385) } }, /incomplete/],
    [{ meta: pullMeta(HEAD, BASE, 0), files: [] }, /empty/],
    [{ meta: pullMeta(HEAD, BASE, 2) }, /incomplete/],
    [{ files: [changedFile('.env')] }, /redacted/],
    [{ files: [changedFile('a.js', '@@ -1 +1 @@\n-old')] }, /incomplete/],
    [{ files: [{ ...changedFile('a.png'), patch: undefined }] }, /incomplete/],
    [{ reviews: [{ id: 1, body: 'x'.repeat(65537) }] }, /oversized/],
    [{ reviews: [{ id: 2, state: 'PENDING', body: 'Private draft' }] }, /Pending review drafts/],
    [{ reviewComments: [{ id: 1, path: '.env' }] }, /unsafe/],
    [{ issueComments: [{ id: 1, body: `ghp_${'x'.repeat(24)}` }] }, /redaction/],
  ];
  for (const [fixture, reason] of cases)
    await assert.rejects(collectReviewEvidence(reviewJob, fakeSpawn(snapshotHandlers(fixture))), reason);
});

test('automated evidence refuses a pull closed while reading patches even when both SHAs stay fixed', async () => {
  const meta = pullMeta();
  const gh = fakeSpawn(snapshotHandlers({ metadataReply: () => response(meta) }));
  await assert.rejects(collectReviewEvidence(reviewJob, { spawn: (argv, options) => {
    if (has(argv, 'patch_base64')) meta.state = 'closed';
    return gh.spawn(argv, options);
  } }), /manifest changed/);
});

test('automated evidence counts UTF-8 bytes of the entire serialized input', async () => {
  const collect = (suffix: string) => collectReviewEvidence(reviewJob, fakeSpawn(snapshotHandlers({
    files: [changedFile('a.js', `@@ -1 +1 @@\n-old\n+new${suffix}`)],
    issueComments: [{ id: 1, body: 'Quoted "feedback"' }],
  })));
  const remaining = 100 * 1024 - Buffer.byteLength((await collect('')).evidence);
  const suffix = 'é'.repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2);
  assert.equal(Buffer.byteLength((await collect(suffix)).evidence), 100 * 1024);
  await assert.rejects(collect(`${suffix}x`), /100 KiB/);
});

test('validators reject traversal, controls, secret paths, and option-like refs', () => {
  assert.equal(validate.isSafeRelativePath('src/index.js'), true);
  assert.equal(validate.isSafeRelativePath('.env.example'), true);
  assert.equal(validate.isSafeRelativePath('../secret'), false);
  assert.equal(validate.isSafeRelativePath('.git/config'), false);
  assert.equal(validate.isSafeRelativePath('src/.env'), false);
  assert.equal(validate.isSafeRelativePath('private.pem'), false);
  assert.equal(validate.isSafeGitRef('-output=bad'), false);
  assert.equal(validate.noControlChars('bad\nvalue'), false);
});

test('git input rejects unknown fields and secret paths before spawning', async () => {
  assert.throws(() => validateGitInput({ operation: 'status', unknown: true }), /unknown fields/);
  const result = await runGit({ directory: '/tmp/repo' }, { operation: 'file', ref: 'main', path: '.env' });
  assert.equal(result.ok, false);
});

test('git status uses valid fixed argv', async () => {
  const expected = ['git', '--no-pager', '-c', 'color.ui=false', 'status', '--short', '--branch'];
  const { spawn, calls } = fakeSpawn([{ match: (argv) => JSON.stringify(argv) === JSON.stringify(expected), reply: response(' M src/index.js') }]);
  const result = await runGit({ directory: '/tmp/repo' }, { operation: 'status' }, { spawn });
  assert.equal(result.ok, true, result.error ?? undefined);
  assert.deepEqual(requiredAt(calls, 0).argv, expected);
});

test('git diff keeps refs and paths as argv data', async () => {
  const { spawn, calls } = fakeSpawn([{
    match: (argv) => argv[4] === 'diff',
    reply: response('diff'),
  }]);
  const result = await runGit(
    { directory: '/tmp/repo' },
    { operation: 'diff', base: 'main', head: 'feature/topic', path: 'src/a b.js' },
    { spawn },
  );
  assert.equal(result.ok, true, result.error ?? undefined);
  assert.deepEqual(requiredAt(calls, 0).argv.slice(0, 12), [
    'git', '--no-pager', '-c', 'color.ui=false', 'diff', '--no-ext-diff', '--no-textconv',
    '--no-renames', 'main', 'feature/topic', '--', 'src/a b.js',
  ]);
  assert.ok(requiredAt(calls, 0).argv.includes(':(exclude,glob)**/.env'));
  assert.ok(requiredAt(calls, 0).argv.includes(':(exclude,glob)**/*.pem'));
});

test('git file and grep use non-shell argv with option separators', async () => {
  const { spawn, calls } = fakeSpawn([
    { match: (argv) => argv[4] === 'show', reply: response('source') },
    { match: (argv) => argv[4] === 'grep', reply: response('src/a.js:1:needle') },
  ]);
  assert.equal((await runGit({ directory: '/tmp/repo' }, { operation: 'file', ref: 'main', path: 'src/a.js' }, { spawn })).ok, true);
  assert.equal((await runGit({ directory: '/tmp/repo' }, { operation: 'grep', pattern: 'needle', path: 'src' }, { spawn })).ok, true);
  assert.equal(requiredAt(calls, 0).argv.at(-1), 'main:src/a.js');
  assert.deepEqual(requiredAt(calls, 1).argv.slice(4, 9), ['grep', '-n', '-e', 'needle', '--']);
  assert.equal(requiredAt(requiredAt(calls, 1).argv, 9), 'src');
  assert.ok(requiredAt(calls, 1).argv.includes(':(exclude,glob)**/secrets/**'));
});

test('GitHub references require exact github.com URLs', () => {
  assert.deepEqual(parseReference('https://github.com/owner/repo/pull/42'), {
    owner: 'owner', repo: 'repo', number: 42, kind: 'pull',
  });
  const issueReference = parseReference('https://github.com/owner/repo/issues/7');
  assert.ok('kind' in issueReference);
  assert.equal(issueReference.kind, 'issue');
  assert.throws(() => parseReference('https://evilgithub.com/owner/repo/pull/42'), /github\.com/);
  assert.throws(() => parseReference('https://github.com/owner/repo/pull/42?x=1'), /github\.com/);
});

test('pull snapshots use GET, normalize pagination, and serialize line maps', async () => {
  const { spawn, calls } = fakeSpawn(snapshotHandlers());
  const snapshot = await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn });
  assert.equal(snapshot.complete, true);
  assert.equal(snapshot.headSha, HEAD);
  assert.deepEqual(requiredAt(snapshot.files, 0).lineMap.left, [1]);
  assert.deepEqual(requiredAt(snapshot.files, 0).lineMap.right, [1]);
  assert.doesNotThrow(() => JSON.stringify(snapshot));
  for (const call of calls) {
    assert.deepEqual(call.argv.slice(0, 4), ['gh', 'api', '--method', 'GET']);
  }
});

test('pull snapshots retry once and reject a second moving head', async () => {
  let metadataCalls = 0;
  const metadataReply = () => {
    metadataCalls += 1;
    const head = metadataCalls <= 1 ? '1'.repeat(40) : '2'.repeat(40);
    return response(pullMeta(head));
  };
  const first = fakeSpawn(snapshotHandlers({ metadataReply }));
  const snapshot = await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: first.spawn });
  assert.equal(snapshot.headSha, '2'.repeat(40));
  assert.equal(snapshot.headChangedDuringAcquisition, true);

  let movingCalls = 0;
  const movingReply = () => response(pullMeta(String(++movingCalls).padStart(40, '0')));
  const moving = fakeSpawn(snapshotHandlers({ metadataReply: movingReply }));
  await assert.rejects(
    pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: moving.spawn }),
    /both snapshot attempts/,
  );
});

test('pull snapshots flag API file limits and redact secret-like patches', async () => {
  const files = [changedFile('.env', '@@ -1 +1 @@\n-secret\n+secret')];
  const { spawn } = fakeSpawn(snapshotHandlers({ meta: pullMeta(HEAD, BASE, 5000), files }));
  const snapshot = await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn });
  assert.equal(snapshot.complete, false);
  assert.equal(requiredAt(snapshot.files, 0).patchRedacted, true);
  assert.equal(requiredAt(snapshot.files, 0).patch, undefined);
});

test('large structurally complete patches below the line-map ceiling do not use changes count as a truncation heuristic', async () => {
  for (const changes of [343, 501, 1000]) {
    const generated = largeMatchingPatch(changes, 16 * 1024);
    const file = changedFile(`src/large-${changes}.js`, generated.patch);
    Object.assign(file, { additions: generated.additions, deletions: generated.deletions, changes });
    const { spawn } = fakeSpawn(snapshotHandlers({ files: [file] }));
    const snapshot = await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn });
    assert.equal(snapshot.reviewability.status, 'complete', String(changes));
    const snapshotFile = requiredAt(snapshot.files, 0);
    assert.equal(snapshotFile.patchEvidence.status, 'complete', String(changes));
    assert.equal(snapshotFile.patchTruncated, false, String(changes));
    assert.equal(snapshotFile.lineMap.left.length > 0, true, String(changes));
    assert.equal(snapshotFile.lineMap.right.length > 0, true, String(changes));
    assert.equal(snapshotFile.patchBytes >= 16 * 1024, true, String(changes));
  }
});

test('malformed, missing, metadata-mismatched, and redacted patches retain no trusted line map', async () => {
  const files = [
    { ...changedFile('src/cut.js', '@@ -1,2 +1,2 @@\n-old\n+new'), additions: 1, deletions: 1, changes: 2 },
    { ...changedFile('src/mismatch.js'), additions: 2, deletions: 1, changes: 3 },
    { ...changedFile('src/missing.js'), patch: undefined },
    changedFile('.env', '@@ -1 +1 @@\n-old\n+new'),
  ];
  const { spawn } = fakeSpawn(snapshotHandlers({ meta: pullMeta(HEAD, BASE, files.length), files }));
  const snapshot = await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn });
  assert.equal(snapshot.reviewability.status, 'unpostable');
  for (const file of snapshot.files) {
    assert.notEqual(file.patchEvidence.status, 'complete');
    assert.deepEqual(file.lineMap.left, []);
    assert.deepEqual(file.lineMap.right, []);
  }
  assert.equal(requiredAt(snapshot.files, 0).patchEvidence.retention, 'full');
  assert.equal(requiredAt(snapshot.files, 1).patchEvidence.reason, 'metadata-mismatch');
  assert.equal(requiredAt(snapshot.files, 2).patchEvidence.reason, 'missing-patch');
  assert.equal(requiredAt(snapshot.files, 3).patchEvidence.reason, 'redacted-path');
});

test('per-file and aggregate patch byte limits are authoritative', async () => {
  const oversized = changedFile('src/oversized.js', `@@ -1 +1 @@\n ${'x'.repeat(1024 * 1024)}`);
  Object.assign(oversized, { additions: 0, deletions: 0, changes: 0 });
  const perFile = fakeSpawn(snapshotHandlers({ files: [oversized] }));
  const perFileSnapshot = await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: perFile.spawn });
  assert.equal(requiredAt(perFileSnapshot.files, 0).patchEvidence.reason, 'per-file-byte-limit');
  assert.deepEqual(requiredAt(perFileSnapshot.files, 0).lineMap.right, []);

  const files = Array.from({ length: 17 }, (_, index) => {
    const file = changedFile(`src/budget-${index}.js`, `@@ -1 +1 @@\n ${'x'.repeat(1024 * 1024 - 128)}`);
    return { ...file, additions: 0, deletions: 0, changes: 0 };
  });
  const aggregate = fakeSpawn(snapshotHandlers({ meta: pullMeta(HEAD, BASE, files.length), files }));
  const aggregateSnapshot = await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: aggregate.spawn });
  assert.equal(aggregateSnapshot.files.at(-1)?.patchEvidence.reason, 'aggregate-byte-limit');
  assert.equal(aggregateSnapshot.files.at(-1)?.patch, undefined);
  assert.deepEqual(aggregateSnapshot.files.at(-1)?.lineMap.left, []);
});

test('snapshot reviewability distinguishes complete, patch-limited, and integrity failures', async () => {
  const complete = fakeSpawn(snapshotHandlers());
  assert.deepEqual(
    (await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: complete.spawn })).reviewability,
    { status: 'complete', inventoryComplete: true, feedbackComplete: true, patchesComplete: true, limitations: [] },
  );
  const missing = fakeSpawn(snapshotHandlers({ files: [{ ...changedFile(), patch: undefined }] }));
  const limited = await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: missing.spawn });
  assert.equal(limited.reviewability.status, 'limited-comment');
  assert.equal(limited.complete, false);
  assert.equal(limited.contentTruncated, true);
  const inventory = fakeSpawn(snapshotHandlers({ meta: pullMeta(HEAD, BASE, 2), files: [changedFile()] }));
  const unpostable = await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: inventory.spawn });
  assert.equal(unpostable.reviewability.status, 'unpostable');
  assert.equal(unpostable.reviewability.inventoryComplete, false);
});

test('changed-file immutable metadata matrix fails compact and full reviewability closed', async () => {
  const head = '41'.repeat(20);
  const invalidFiles = [
    { label: 'missing filename', file: { ...changedFile(), filename: undefined } },
    { label: 'unsafe filename', file: { ...changedFile(), filename: '../unsafe.js' } },
    { label: 'missing status', file: { ...changedFile(), status: undefined } },
    { label: 'invalid status', file: { ...changedFile(), status: 'mystery' } },
    { label: 'missing sha', file: { ...changedFile(), sha: undefined } },
    { label: 'invalid sha', file: { ...changedFile(), sha: 'not-a-blob' } },
    { label: 'missing additions', file: { ...changedFile(), additions: undefined } },
    { label: 'negative additions', file: { ...changedFile(), additions: -1 } },
    { label: 'fractional additions', file: { ...changedFile(), additions: 0.5 } },
    { label: 'missing deletions', file: { ...changedFile(), deletions: undefined } },
    { label: 'negative deletions', file: { ...changedFile(), deletions: -1 } },
    { label: 'missing changes', file: { ...changedFile(), changes: undefined } },
    { label: 'negative changes', file: { ...changedFile(), changes: -1 } },
    { label: 'inconsistent totals', file: { ...changedFile(), changes: 3 } },
    { label: 'rename missing previous path', file: { ...changedFile(), status: 'renamed' } },
    { label: 'rename unsafe previous path', file: { ...changedFile(), status: 'renamed', previous_filename: '../old.js' } },
  ];
  for (const { label, file } of invalidFiles) {
    // Each case deliberately violates the otherwise required raw GitHub file shape.
    const handlers = snapshotHandlers({ meta: pullMeta(head), files: [file as unknown as RawPullFile] });
    const manifest = await pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: fakeSpawn(handlers).spawn });
    assert.equal(manifest.reviewability.status, 'unpostable', label);
    assert.equal(manifest.reviewability.inventoryComplete, false, label);
    const snapshot = await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: fakeSpawn(handlers).spawn });
    assert.equal(snapshot.reviewability.status, 'unpostable', label);
    assert.equal(snapshot.reviewability.inventoryComplete, false, label);
    assert.equal(requiredAt(snapshot.files, 0).patchEvidence.validation.metadata, false, label);
  }
});

test('valid added, modified, renamed, removed, and binary files preserve legitimate reviewability', async () => {
  const head = '42'.repeat(20);
  const files = [
    { ...changedFile('src/added.js', '@@ -0,0 +1 @@\n+new'), status: 'added', additions: 1, deletions: 0, changes: 1 },
    changedFile('src/modified.js'),
    { ...changedFile('src/renamed.js'), status: 'renamed', previous_filename: 'src/old-name.js' },
    { ...changedFile('src/removed.js', '@@ -1 +0,0 @@\n-old'), status: 'removed', additions: 0, deletions: 1, changes: 1 },
    { ...changedFile('assets/binary.png'), patch: undefined, additions: 0, deletions: 0, changes: 0 },
  ];
  const handlers = snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files });
  const manifest = await pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: fakeSpawn(handlers).spawn });
  assert.equal(manifest.reviewability.status, 'manifest');
  assert.equal(manifest.reviewability.inventoryComplete, true);
  assert.equal(requiredAt(manifest.files, 1).previousPath, null);
  const snapshot = await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: fakeSpawn(handlers).spawn });
  assert.equal(snapshot.reviewability.status, 'limited-comment');
  assert.equal(snapshot.reviewability.inventoryComplete, true);
  assert.equal(snapshot.files.slice(0, 4).every(file => file.patchEvidence.status === 'complete'), true);
  assert.equal(requiredAt(snapshot.files, 4).patchEvidence.reason, 'missing-patch');
  assert.match(requiredAt(snapshot.files, 3).sha ?? '', /^[0-9a-f]{40}$/);
});

test('compact manifest exposes bounded objective text under its content identity', async () => {
  const title = 'T'.repeat(700);
  const body = 'B'.repeat(20_000);
  const handlers = snapshotHandlers({ meta: pullMeta(HEAD, BASE, 1, 42, { title, body }) });
  const manifest = await pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: fakeSpawn(handlers).spawn });
  assert.ok(manifest.pull.title.length <= 512);
  assert.ok(manifest.pull.body.length <= 16 * 1024);
  assert.match(manifest.pull.title, /truncated/);
  assert.match(manifest.pull.body, /truncated/);
  assert.deepEqual(manifest.pull.objectiveText, { titleTruncated: true, bodyTruncated: true, complete: false });
  assert.match(manifest.pull.contentDigest, /^[0-9a-f]{64}$/);
  assert.ok(manifest.warnings.some(warning => warning.includes('objective text was bounded')));
});

test('rename source path binds snapshot, feedback, evidence, and batch identities', async () => {
  const head = '44'.repeat(20);
  const first = { ...changedFile('src/renamed.js'), status: 'renamed', previous_filename: 'src/old-a.js' };
  const second = { ...first, previous_filename: 'src/old-b.js' };
  const meta = pullMeta(head);
  const firstIdentity = {
    owner: 'owner', repo: 'repo', number: 42, baseSha: BASE, diffBaseSha: BASE, headOwner: HEAD_OWNER, headRepo: HEAD_REPO, headSha: head,
    snapshotId: snapshotId('owner', 'repo', 42, head, BASE, [first]),
    feedbackDigest: digestSnapshot(meta, [first], [], [], []),
    evidenceDigest: digestEvidence(head, BASE, [first]),
  };
  const secondIdentity = {
    owner: 'owner', repo: 'repo', number: 42, baseSha: BASE, diffBaseSha: BASE, headOwner: HEAD_OWNER, headRepo: HEAD_REPO, headSha: head,
    snapshotId: snapshotId('owner', 'repo', 42, head, BASE, [second]),
    feedbackDigest: digestSnapshot(meta, [second], [], [], []),
    evidenceDigest: digestEvidence(head, BASE, [second]),
  };
  assert.notEqual(firstIdentity.snapshotId, secondIdentity.snapshotId);
  assert.notEqual(firstIdentity.feedbackDigest, secondIdentity.feedbackDigest);
  assert.notEqual(firstIdentity.evidenceDigest, secondIdentity.evidenceDigest);
  assert.notEqual(
    digestRawFileBatch(firstIdentity, [first.filename], [first]),
    digestRawFileBatch(firstIdentity, [second.filename], [second]),
  );

  const firstManifest = await pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, {
    spawn: fakeSpawn(snapshotHandlers({ meta, files: [first] })).spawn,
  });
  const secondManifest = await pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, {
    spawn: fakeSpawn(snapshotHandlers({ meta, files: [second] })).spawn,
  });
  assert.equal(requiredAt(firstManifest.files, 0).previousPath, 'src/old-a.js');
  assert.equal(requiredAt(secondManifest.files, 0).previousPath, 'src/old-b.js');
  assert.notEqual(firstManifest.snapshotId, secondManifest.snapshotId);
  assert.notEqual(firstManifest.feedbackDigest, secondManifest.feedbackDigest);
  assert.notEqual(firstManifest.evidenceDigest, secondManifest.evidenceDigest);
});

test('same-head rename source drift rejects stale v5 provenance without POST', async () => {
  const head = '45'.repeat(20);
  const reviewed = { ...changedFile(), status: 'renamed', previous_filename: 'src/original-a.js' };
  const drifted = { ...reviewed, previous_filename: 'src/original-b.js' };
  const fake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head), files: [drifted] }),
    { match: argv => argv.includes('POST'), reply: response({ id: 450 }) },
  ]);
  const result = await postReview(reviewInput({ head, files: [reviewed], comments: [] }),
    { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.ok, false);
  assert.match(result.error, /bounded manifest (?:snapshotId|feedbackDigest|evidenceDigest) mismatch/);
  assert.equal(fake.calls.some(call => call.argv.includes('POST')), false);
});

test('formal v5 posting cannot derive complete evidence from malformed file metadata', async () => {
  const head = '43'.repeat(20);
  const files = [{ ...changedFile(), sha: undefined }];
  const fake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head), files: files as unknown as RawPullFile[] }),
    { match: argv => argv.includes('POST'), reply: response({ id: 430 }) },
  ]);
  const result = await postReview(reviewInput({ head, files: files as unknown as RawPullFile[], comments: [] }), { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.ok, false);
  assert.match(result.error, /unpostable/);
  assert.equal(fake.calls.some(call => call.argv.includes('POST')), false);
});

test('source-at-SHA rejects secret paths and bounds content', async () => {
  await assert.rejects(fetchSourceAtSha({ owner: 'owner', repo: 'repo', sha: HEAD, path: '.env' }), /path/);
  const large = Buffer.from('x'.repeat(1024 * 1024 + 10)).toString('base64');
  const { spawn } = fakeSpawn([{
    match: (argv) => has(argv, 'contents/src%2Fbig.js') || has(argv, 'contents/src/big.js'),
    reply: response({ name: 'big.js', size: 1024 * 1024 + 10, encoding: 'base64', content: large }),
  }]);
  const source = await fetchSourceAtSha({ owner: 'owner', repo: 'repo', sha: HEAD, path: 'src/big.js' }, { spawn });
  assert.equal(source.contentTruncated, true);
});

test('strict review payload validates nested schema and rejects unknown fields', () => {
  const input = reviewInput();
  const canonical = validateReviewPayload(input);
  assert.equal(canonical.target.number, 42);
  assert.match(canonical.snapshot.id, /^naru-snap-/);
  assert.throws(() => validateReviewPayload({ ...input, endpoint: 'evil' }), /unknown fields/);
  assert.throws(() => validateReviewPayload({
    ...input,
    reviewResult: { ...input.reviewResult, event: 'APPROVE' },
  }), /unknown fields/);
});

test('v5 payload validation enforces version-specific findings and rejects caller events', () => {
  const input = reviewInputV3({ findings: [
    { body: 'General observation', priority: 'P3', severity: 'Low', confidence: 'Medium' },
    { path: 'src/index.js', body: 'Path-level blocker', priority: 'P1', severity: 'High', confidence: 'High' },
    { path: 'src/index.js', line: 1, side: 'RIGHT', body: 'Inline issue', priority: 'P2', severity: 'Medium', confidence: 'High' },
  ] });
  const canonical = validateReviewPayload(input);
  assert.equal(canonical.schemaVersion, 5);
  assert.equal(canonical.findings.length, 3);
  assert.throws(() => validateReviewPayload({
    reviewResult: { ...input.reviewResult, event: 'APPROVE' },
  }), /unknown fields/);
  const partialLocation = structuredClone(input);
  partialLocation.reviewResult.findings[0] = {
    path: 'src/index.js', line: 1, body: 'Missing side', priority: 'P1', severity: 'High', confidence: 'High',
  };
  assert.throws(() => validateReviewPayload(partialLocation), /line and side together/);
  const callerAssertsPosture = reviewInputV3({ posture: 'limited' });
  callerAssertsPosture.reviewResult.coverage.complete = false;
  assert.throws(() => validateReviewPayload(callerAssertsPosture), /unknown fields/);
});

test('release-critical v5 filters findings and enforces mechanically derived conclusion', () => {
  const clear = reviewInputV3({ findings: [], conclusion: 'clear' });
  clear.reviewResult.reviewProfile = 'release-critical';
  clear.reviewResult.outputMode = 'concise';
  clear.reviewResult.objectiveAssessment = {
    source: 'pull-request', status: 'met', confidence: 'High', summary: 'Objective met.', rationale: 'All manifest evidence supports it.',
  };
  const validatedClear = validateReviewPayload(clear);
  assert.equal(validatedClear.schemaVersion, 5);
  if (validatedClear.schemaVersion !== 5) throw new Error('expected v5');
  assert.equal(validatedClear.conclusion, 'clear');

  const disallowed = [
    { priority: 'P2', severity: 'High', confidence: 'High' },
    { priority: 'P1', severity: 'Medium', confidence: 'High' },
    { priority: 'P1', severity: 'High', confidence: 'Low' },
  ];
  for (const fields of disallowed) {
    const input = structuredClone(clear);
    input.reviewResult.conclusion = 'informational';
    input.reviewResult.findings = [{ body: 'Risk', ...fields } as TestFinding];
    assert.throws(() => validateReviewPayload(input), /release-critical findings/);
  }

  const mismatch = structuredClone(clear);
  mismatch.reviewResult.conclusion = 'informational';
  assert.throws(() => validateReviewPayload(mismatch), /mechanically derived conclusion=clear/);
});

test('release-critical objective miss blocks without an invented finding', async () => {
  const head = '4'.repeat(40);
  const input = reviewInputV3({ head, findings: [], submissionPolicy: 'select-state', conclusion: 'blocking' });
  input.reviewResult.reviewProfile = 'release-critical';
  input.reviewResult.outputMode = 'concise';
  input.reviewResult.objectiveAssessment = {
    source: 'pull-request', status: 'missed', confidence: 'High', summary: 'Objective missed.', rationale: 'The required behavior is absent.',
  };
  let posted = {} as PostedReview;
  const fake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head) }),
    { match: argv => argv.includes('POST'), reply: (_argv, options) => { posted = parsePostedReview(options); return response({ id: 880 }); } },
  ]);
  const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.ok, true, result.error);
  assert.equal(posted.event, 'REQUEST_CHANGES');
  assert.equal(result.data.derivedConclusion, 'blocking');
  assert.equal(result.data.objectiveAssessment.status, 'missed');
  assert.match(posted.body, /Release-critical review: blocked/);
});

test('release-critical medium-confidence risk stays COMMENT and clear approval is quiet', async () => {
  const mediumHead = '5'.repeat(40);
  const medium = reviewInputV3({ head: mediumHead, submissionPolicy: 'select-state', conclusion: 'informational', findings: [
    { path: 'src/index.js', body: 'Credible release risk.', priority: 'P1', severity: 'High', confidence: 'Medium' },
  ] });
  medium.reviewResult.reviewProfile = 'release-critical';
  medium.reviewResult.outputMode = 'concise';
  medium.reviewResult.objectiveAssessment = { source: 'pull-request', status: 'met', confidence: 'High', summary: 'Objective met.', rationale: 'Evidence supports it.' };
  let mediumPost = {} as PostedReview;
  const mediumFake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(mediumHead) }),
    { match: argv => argv.includes('POST'), reply: (_argv, options) => { mediumPost = parsePostedReview(options); return response({ id: 881 }); } },
  ]);
  assert.equal((await postReview(medium, { agent: 'naru' }, { spawn: mediumFake.spawn })).ok, true);
  assert.equal(mediumPost.event, 'COMMENT');
  assert.match(mediumPost.body, /Release-critical review: unresolved/);

  const clearHead = '6'.repeat(40);
  const clear = reviewInputV3({ head: clearHead, submissionPolicy: 'select-state', conclusion: 'clear', findings: [] });
  clear.reviewResult.reviewProfile = 'release-critical';
  clear.reviewResult.outputMode = 'concise';
  clear.reviewResult.objectiveAssessment = { source: 'pull-request', status: 'met', confidence: 'High', summary: 'Objective met.', rationale: 'Evidence supports it.' };
  let clearPost = {} as PostedReview;
  const clearFake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(clearHead) }),
    { match: argv => argv.includes('POST'), reply: (_argv, options) => { clearPost = parsePostedReview(options); return response({ id: 882 }); } },
  ]);
  assert.equal((await postReview(clear, { agent: 'naru' }, { spawn: clearFake.spawn })).ok, true);
  assert.equal(clearPost.event, 'APPROVE');
  assert.match(clearPost.body, /Release-critical review: clear\./);
  assert.doesNotMatch(clearPost.body, /## Verdict/);
});

test('truncated pull-request objective text forces release-critical uncertainty and COMMENT in both directions', async () => {
  const cases = [
    { seed: 'c1', status: 'met', conclusion: 'clear' },
    { seed: 'c2', status: 'missed', conclusion: 'blocking' },
  ];
  for (const item of cases) {
    const head = item.seed.repeat(20);
    const metaOverrides = { title: 'T'.repeat(700), body: 'B'.repeat(20_000) };
    const input = reviewInputV3({ head, metaOverrides, findings: [], submissionPolicy: 'select-state', conclusion: item.conclusion });
    input.reviewResult.reviewProfile = 'release-critical';
    input.reviewResult.outputMode = 'concise';
    input.reviewResult.objectiveAssessment = {
      source: 'pull-request', status: item.status, confidence: 'High', summary: `Objective ${item.status}.`, rationale: 'Caller assessment.',
    };
    let posted = {} as PostedReview;
    const fake = fakeSpawn([
      ...snapshotHandlers({ meta: pullMeta(head, BASE, 1, 42, metaOverrides) }),
      { match: argv => argv.includes('POST'), reply: (_argv, options) => { posted = parsePostedReview(options); return response({ id: Number.parseInt(item.seed, 16) }); } },
    ]);
    const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
    assert.equal(result.ok, true, result.error);
    assert.equal(posted.event, 'COMMENT');
    assert.equal(result.data.derivedConclusion, 'informational');
    assert.deepEqual(
      { source: result.data.objectiveAssessment.source, status: result.data.objectiveAssessment.status, confidence: result.data.objectiveAssessment.confidence },
      { source: 'pull-request', status: 'unclear', confidence: 'Low' },
    );
    assert.match(posted.body, /Release-critical review: unresolved/);
    assert.match(posted.body, /objective text is incomplete/);
  }
});

test('bounded current-request objective remains formally eligible when PR objective text is truncated', async () => {
  const head = 'c3'.repeat(20);
  const metaOverrides = { title: 'T'.repeat(700) };
  const input = reviewInputV3({ head, metaOverrides, findings: [], submissionPolicy: 'select-state', conclusion: 'clear' });
  input.reviewResult.reviewProfile = 'release-critical';
  input.reviewResult.outputMode = 'concise';
  input.reviewResult.objectiveAssessment = {
    source: 'current-request', status: 'met', confidence: 'High', summary: 'Requested objective met.', rationale: 'Bounded current request and evidence agree.',
  };
  let posted = {} as PostedReview;
  const fake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head, BASE, 1, 42, metaOverrides) }),
    { match: argv => argv.includes('POST'), reply: (_argv, options) => { posted = parsePostedReview(options); return response({ id: 195 }); } },
  ]);
  const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.ok, true, result.error);
  assert.equal(posted.event, 'APPROVE');
  assert.equal(result.data.objectiveAssessment.source, 'current-request');
});

test('release-critical blockers with stale paths or invalid lines downgrade to final COMMENT', async () => {
  const cases: Array<{ seed: string; finding: TestFinding }> = [
    { seed: 'c4', finding: { path: 'src/removed.js', body: 'Stale path blocker.', priority: 'P1', severity: 'High', confidence: 'High' } },
    { seed: 'c5', finding: { path: 'src/index.js', line: 999, side: 'RIGHT', body: 'Invalid line blocker.', priority: 'P1', severity: 'High', confidence: 'High' } },
  ];
  for (const item of cases) {
    const head = item.seed.repeat(20);
    const input = reviewInputV3({ head, findings: [item.finding], submissionPolicy: 'select-state', conclusion: 'blocking' });
    input.reviewResult.reviewProfile = 'release-critical';
    input.reviewResult.outputMode = 'concise';
    input.reviewResult.objectiveAssessment = {
      source: 'pull-request', status: 'met', confidence: 'High', summary: 'Objective met.', rationale: 'Complete objective text.',
    };
    let posted = {} as PostedReview;
    const fake = fakeSpawn([
      ...snapshotHandlers({ meta: pullMeta(head) }),
      { match: argv => argv.includes('POST'), reply: (_argv, options) => { posted = parsePostedReview(options); return response({ id: Number.parseInt(item.seed, 16) }); } },
    ]);
    const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
    assert.equal(result.ok, true, result.error);
    assert.equal(posted.event, 'COMMENT');
    assert.equal(result.data.derivedConclusion, 'informational');
    assert.equal(result.data.droppedBlocker, true);
    assert.match(posted.body, /Release-critical review: unresolved/);
  }
});

test('review payload accepts aliases but rejects dual canonical and alias keys', () => {
  const aliased = structuredClone(reviewInput());
  aliased.reviewResult.target.number = aliased.reviewResult.target.pullNumber;
  delete (aliased.reviewResult.target as { pullNumber?: number }).pullNumber;
  aliased.reviewResult.snapshot.snapshotId = aliased.reviewResult.snapshot.id;
  delete (aliased.reviewResult.snapshot as { id?: string }).id;
  assert.equal(validateReviewPayload(aliased).target.number, 42);

  const dualTarget = structuredClone(reviewInput());
  dualTarget.reviewResult.target.number = dualTarget.reviewResult.target.pullNumber;
  assert.throws(() => validateReviewPayload(dualTarget), /both pullNumber and number/);
  const dualSnapshot = structuredClone(reviewInput());
  dualSnapshot.reviewResult.snapshot.snapshotId = dualSnapshot.reviewResult.snapshot.id;
  assert.throws(() => validateReviewPayload(dualSnapshot), /both id and snapshotId/);
});

test('post tool accepts only the orchestrator identity and rejects all others before I/O', async () => {
  const denied = [
    undefined,
    'other',
    'naru-review-post',
    ...NON_POSTING_AGENTS,
  ];
  for (const agent of denied) {
    let ioCalls = 0;
    const result = await postReview(reviewInput(), agent ? { agent } : undefined, {
      spawn: async () => {
        ioCalls += 1;
        throw new Error('unexpected I/O');
      },
    });
    assert.match(result.error, /identity/, String(agent));
    assert.deepEqual(
      { postAttempted: result.postAttempted, correctable: result.correctable, outcomeUnknown: result.outcomeUnknown },
      { postAttempted: false, correctable: false, outcomeUnknown: false },
      String(agent),
    );
    assert.equal(ioCalls, 0, String(agent));
  }
  const input = reviewInput({ status: 'incomplete', degraded: true });
  input.reviewResult.submissionMode = 'complete';
  const fake = fakeSpawn(snapshotHandlers());
  const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
  assert.match(result.error, /submissionMode=limited/);
  assert.equal(fake.calls.some(call => call.argv.includes('POST')), false);
});

test('a correctable invalid preflight can be corrected with exactly one POST total', async () => {
  const head = '9'.repeat(40);
  const { spawn, calls } = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head) }),
    { match: (argv) => argv.includes('POST'), reply: response({ id: 301 }) },
  ]);
  const invalid = structuredClone(reviewInput({ head }));
  invalid.reviewResult.unknown = true;
  const rejected = await postReview(invalid, { agent: 'naru' }, { spawn });
  assert.equal(rejected.postAttempted, false);
  assert.equal(rejected.correctable, true);
  assert.equal(rejected.outcomeUnknown, false);
  const posted = await postReview(reviewInput({ head }), { agent: 'naru' }, { spawn });
  assert.equal(posted.ok, true, posted.error);
  assert.equal(posted.postAttempted, true);
  assert.equal(posted.correctable, false);
  assert.equal(posted.outcomeUnknown, false);
  assert.equal(calls.filter((call) => call.argv.includes('POST')).length, 1);
});

test('post tool rejects initial mode for incomplete and degraded reviews before POST', async () => {
  for (const status of ['incomplete', 'partial']) {
    const input = reviewInput({ status, degraded: true });
    input.reviewResult.submissionMode = 'complete';
    const fake = fakeSpawn(snapshotHandlers());
    assert.match((await postReview(input, { agent: 'naru' }, { spawn: fake.spawn })).error, /submissionMode=limited/);
    assert.equal(fake.calls.some(call => call.argv.includes('POST')), false);
  }
});

test('post tool rejects initial submissionMode for limited coverage before POST', async () => {
  const input = reviewInput({ snapshotComplete: false });
  input.reviewResult.submissionMode = 'complete';
  const fake = fakeSpawn(snapshotHandlers());
  const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.postAttempted, false);
  assert.equal(result.correctable, true);
  assert.equal(result.outcomeUnknown, false);
  assert.match(result.error, /explicit review request/);
  assert.equal(fake.calls.some(call => call.argv.includes('POST')), false);
});

test('post tool preserves body, hard-codes COMMENT and commit_id, and posts once', async () => {
  let posted = {} as PostedReview;
  const handlers: SpawnHandler[] = [
    ...snapshotHandlers(),
    {
      match: (argv) => argv.includes('POST'),
      reply: (_argv, options) => {
        posted = parsePostedReview(options);
        return response({ id: 99, html_url: 'https://github.com/owner/repo/pull/42#pullrequestreview-99' });
      },
    },
  ];
  const { spawn, calls } = fakeSpawn(handlers);
  const input = reviewInput();
  const result = await postReview(input, { agent: 'naru' }, { spawn });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.postAttempted, true);
  assert.equal(result.outcomeUnknown, false);
  assert.equal(posted.event, 'COMMENT');
  assert.equal(posted.commit_id, HEAD);
  assert.match(posted.body, /## Verdict/);
  assert.match(posted.body, /^<!-- naru-review:/);
  assert.equal(calls.filter((call) => call.argv.includes('POST')).length, 1);
});

test('v3 limited patch evidence posts one COMMENT with a generated banner and no inline comment', async () => {
  const head = '01'.repeat(20);
  const files = [{ ...changedFile(), patch: undefined }];
  let posted = {} as PostedReview;
  const { spawn, calls } = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head), files }),
    { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
      posted = parsePostedReview(options);
      return response({ id: 401 });
    } },
  ]);
  const input = reviewInputV3({
    head, files, posture: 'limited', limitations: ['GitHub did not provide the file patch'],
    submissionPolicy: 'approve-if-clear', conclusion: 'clear',
    findings: [{ path: 'src/index.js', line: 1, side: 'RIGHT', body: 'Potential issue', priority: 'P1', severity: 'High', confidence: 'High' }],
  });
  const result = await postReview(input, { agent: 'naru' }, { spawn });
  assert.equal(result.ok, true, result.error);
  assert.equal(posted.event, 'COMMENT');
  assert.equal(posted.comments.length, 0);
  assert.match(posted.body, /\*\*Limited review:\*\*/);
  assert.equal(result.data.evidencePosture, 'limited');
  assert.equal(calls.filter((call) => call.argv.includes('POST')).length, 1);
});

test('payload-incomplete evidence forces every formal policy to one visible limited COMMENT', async () => {
  const blocker = { path: 'src/index.js', body: 'Eligible blocker', priority: 'P1', severity: 'High', confidence: 'High' };
  const cases = [
    { seed: '8a', policy: 'approve-if-clear', conclusion: 'clear', findings: [] },
    { seed: '8b', policy: 'request-changes-if-blocked', conclusion: 'blocking', findings: [blocker] },
    { seed: '8c', policy: 'select-state', conclusion: 'blocking', findings: [blocker] },
  ];
  for (const item of cases) {
    const head = item.seed.repeat(20);
    let posted = {} as PostedReview;
    const { spawn, calls } = fakeSpawn([
      ...snapshotHandlers({ meta: pullMeta(head) }),
      { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
        posted = parsePostedReview(options);
        return response({ id: Number.parseInt(item.seed, 16) });
      } },
    ]);
    const result = await postReview(reviewInputV3({
      head,
      posture: 'limited',
      limitations: [],
      snapshotComplete: false,
      snapshotWarnings: ['Original review snapshot omitted material evidence'],
      submissionPolicy: item.policy,
      conclusion: item.conclusion,
      findings: item.findings,
    }), { agent: 'naru' }, { spawn });
    assert.equal(result.ok, true, result.error);
    assert.equal(posted.event, 'COMMENT');
    assert.equal(result.data.evidencePosture, 'limited');
    assert.match(posted.body, /\*\*Limited review:\*\*/);
    assert.match(posted.body, /review coverage is incomplete/);
    assert.equal(calls.filter((call) => call.argv.includes('POST')).length, 1);
  }
});

test('payload-incomplete evidence requires limited posture before any POST', async () => {
  const head = '8d'.repeat(20);
  const { spawn, calls } = fakeSpawn(snapshotHandlers({ meta: pullMeta(head) }));
  const input = reviewInputV3({
    head,
    posture: 'complete',
    snapshotComplete: false,
    snapshotWarnings: ['Material evidence was unavailable'],
    submissionPolicy: 'approve-if-clear',
    conclusion: 'clear',
  });
  input.reviewResult.submissionMode = 'complete';
  const result = await postReview(input, { agent: 'naru' }, { spawn });
  assert.equal(result.ok, false);
  assert.equal(result.correctable, true);
  assert.match(result.error, /submissionMode=limited/);
  assert.equal(calls.some((call) => call.argv.includes('POST')), false);
});

test('complete v3 evidence with honest non-material limitations remains formally eligible', async () => {
  const head = '8e'.repeat(20);
  let posted = {} as PostedReview;
  const { spawn, calls } = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head) }),
    { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
      posted = parsePostedReview(options);
      return response({ id: 814 });
    } },
  ]);
  const result = await postReview(reviewInputV3({
    head,
    posture: 'complete',
    limitations: ['Browser suite was not run'],
    snapshotComplete: true,
    submissionPolicy: 'approve-if-clear',
    conclusion: 'clear',
    body: 'Review complete. Browser suite was not run.',
  }), { agent: 'naru' }, { spawn });
  assert.equal(result.ok, true, result.error);
  assert.equal(posted.event, 'APPROVE');
  assert.equal(result.data.evidencePosture, 'complete');
  assert.match(posted.body, /Browser suite was not run/);
  assert.doesNotMatch(posted.body, /\*\*Limited review:\*\*/);
  assert.equal(calls.filter((call) => call.argv.includes('POST')).length, 1);
});

test('inventory and feedback integrity gaps refuse every v3 submission policy', async () => {
  for (const [index, submissionPolicy] of ['comment-only', 'approve-if-clear', 'request-changes-if-blocked', 'select-state'].entries()) {
    const head = `1${index}`.repeat(20);
    const files = [changedFile()];
    const { spawn, calls } = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, 2), files }));
    const input = reviewInputV3({ head, files, submissionPolicy, conclusion: 'blocking' });
    const result = await postReview(input, { agent: 'naru' }, { spawn });
    assert.equal(result.ok, false);
    assert.match(result.error, /unpostable/);
    assert.equal(calls.some((call) => call.argv.includes('POST')), false);
  }
  const head = '15'.repeat(20);
  const issueComments = Array.from({ length: 1001 }, (_, id) => ({ id, body: 'feedback' }));
  const { spawn, calls } = fakeSpawn(snapshotHandlers({ meta: pullMeta(head), issueComments }));
  const result = await postReview(
    reviewInputV3({ head, issueComments }),
    { agent: 'naru' },
    { spawn },
  );
  assert.match(result.error, /unpostable/);
  assert.equal(calls.some((call) => call.argv.includes('POST')), false);
});

test('APPROVE is derived only for complete clear non-draft non-self reviews without blockers', async () => {
  const cases = [
    { seed: '21', expected: 'APPROVE' },
    { seed: '22', expected: 'COMMENT', findings: [{ path: 'src/index.js', body: 'Blocker', priority: 'P1', severity: 'High', confidence: 'High' }] },
    { seed: '23', expected: 'COMMENT', draft: true },
    { seed: '24', expected: 'COMMENT', actor: 'AUTHOR' },
    { seed: '26', expected: 'COMMENT', findings: [{ body: 'Unlocated blocker', priority: 'P0', severity: 'Critical', confidence: 'High' }] },
    { seed: '27', expected: 'COMMENT', findings: [{ path: 'src/index.js', line: 999, side: 'RIGHT', body: 'Dropped blocker', priority: 'P1', severity: 'High', confidence: 'High' }] },
    { seed: '28', expected: 'COMMENT', draft: undefined },
    { seed: '29', expected: 'COMMENT', draft: 'unknown' },
  ];
  for (const item of cases) {
    const head = item.seed.repeat(20);
    let posted = {} as PostedReview;
    const meta = pullMeta(head, BASE, 1, 42, Object.hasOwn(item, 'draft') ? { draft: item.draft } : {});
    const { spawn } = fakeSpawn([
      ...snapshotHandlers({ meta, actor: item.actor }),
      { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
        posted = parsePostedReview(options);
        return response({ id: Number(item.seed) });
      } },
    ]);
    const result = await postReview(reviewInputV3({
      head, submissionPolicy: 'approve-if-clear', conclusion: 'clear', findings: item.findings,
    }), { agent: 'naru' }, { spawn });
    assert.equal(result.ok, true, result.error);
    assert.equal(posted.event, item.expected);
    assert.equal(result.data.event, item.expected);
    assert.equal(result.data.submissionPolicy, 'approve-if-clear');
  }
  const head = '25'.repeat(20);
  const closed = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, 1, 42, { state: 'closed' }) }));
  const result = await postReview(
    reviewInputV3({ head, submissionPolicy: 'approve-if-clear', conclusion: 'clear' }),
    { agent: 'naru' }, { spawn: closed.spawn },
  );
  assert.match(result.error, /not open/);
  assert.equal(closed.calls.some((call) => call.argv.includes('POST')), false);
});

test('REQUEST_CHANGES requires a final eligible blocker and otherwise falls back to COMMENT', async () => {
  const cases = [
    {
      seed: '31', expected: 'REQUEST_CHANGES',
      finding: { path: 'src/index.js', body: 'Blocking path issue', priority: 'P0', severity: 'Critical', confidence: 'High' },
    },
    {
      seed: '32', expected: 'COMMENT',
      finding: { path: 'src/index.js', line: 999, side: 'RIGHT', body: 'Stale location', priority: 'P1', severity: 'High', confidence: 'High' },
    },
    {
      seed: '33', expected: 'COMMENT',
      finding: { path: 'src/index.js', body: 'Uncertain', priority: 'P1', severity: 'High', confidence: 'Medium' },
    },
    {
      seed: '34', expected: 'COMMENT',
      finding: { path: 'src/missing.js', body: 'Missing path', priority: 'P1', severity: 'High', confidence: 'High' },
    },
    {
      seed: '37', expected: 'COMMENT', draft: undefined,
      finding: { path: 'src/index.js', body: 'Unknown-draft blocker', priority: 'P1', severity: 'High', confidence: 'High' },
    },
    {
      seed: '38', expected: 'COMMENT', draft: 'malformed',
      finding: { path: 'src/index.js', body: 'Malformed-draft blocker', priority: 'P1', severity: 'High', confidence: 'High' },
    },
    {
      seed: '39', expected: 'COMMENT', conclusion: 'clear',
      finding: { path: 'src/index.js', body: 'Clear-conclusion blocker', priority: 'P1', severity: 'High', confidence: 'High' },
    },
    {
      seed: '3a', expected: 'COMMENT', conclusion: 'informational',
      finding: { path: 'src/index.js', body: 'Informational-conclusion blocker', priority: 'P1', severity: 'High', confidence: 'High' },
    },
  ];
  for (const item of cases) {
    const head = item.seed.repeat(20);
    let posted = {} as PostedReview;
    const meta = pullMeta(head, BASE, 1, 42, Object.hasOwn(item, 'draft') ? { draft: item.draft } : {});
    const { spawn } = fakeSpawn([
      ...snapshotHandlers({ meta }),
      { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
        posted = parsePostedReview(options);
        return response({ id: Number.parseInt(item.seed, 16) });
      } },
    ]);
    const result = await postReview(reviewInputV3({
      head, submissionPolicy: 'request-changes-if-blocked', conclusion: item.conclusion ?? 'blocking', findings: [item.finding],
    }), { agent: 'naru' }, { spawn });
    assert.equal(result.ok, true, result.error);
    assert.equal(posted.event, item.expected);
    assert.equal(result.data.submissionPolicy, 'request-changes-if-blocked');
    if (item.seed === '31') {
      assert.match(posted.body, /Blocking path issue/);
      assert.match(posted.body, /P0 · Critical · High confidence/);
      assert.match(posted.body, /src\/index\.js/);
      assert.match(posted.body, /no inline location was supplied/);
    }
    if (item.seed === '32') {
      assert.match(posted.body, /Stale location/);
      assert.match(posted.body, /line and side are not present/);
    }
  }
});

test('v5 renders every non-inline finding safely and refuses redacted paths', async () => {
  const head = '35'.repeat(20);
  let posted = {} as PostedReview;
  const { spawn } = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head) }),
    { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
      posted = parsePostedReview(options);
      return response({ id: 435 });
    } },
  ]);
  const markerText = '<!-- naru-review:owner/repo#42 head=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa digest=' + 'f'.repeat(64) + ' -->';
  const result = await postReview(reviewInputV3({
    head,
    findings: [
      { body: `Unlocated ${markerText}`, priority: 'P2', severity: 'Medium', confidence: 'High' },
      { path: 'src/index.js', body: 'Path-level observation', priority: 'P3', severity: 'Low', confidence: 'Medium' },
      { path: 'src/index.js', line: 999, side: 'RIGHT', body: 'Invalid line observation', priority: 'P2', severity: 'Medium', confidence: 'High' },
    ],
  }), { agent: 'naru' }, { spawn });
  assert.equal(result.ok, true, result.error);
  assert.match(posted.body, /Unlocated &lt;!-- naru-review:/);
  assert.match(posted.body, /Path-level observation/);
  assert.match(posted.body, /Invalid line observation/);
  assert.match(posted.body, /no path or inline location was supplied/);
  assert.match(posted.body, /line and side are not present/);
  assert.equal((posted.body.match(/<!-- naru-review:/g) ?? []).length, 1);

  const redactedHead = '36'.repeat(20);
  const files = [{ ...changedFile('src/safe.js'), previous_filename: '.env' }];
  const redacted = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(redactedHead), files }),
  ]);
  const redactedResult = await postReview(reviewInputV3({
    head: redactedHead,
    files,
    posture: 'limited',
    limitations: ['One path was redacted'],
    findings: [{ path: 'src/safe.js', body: 'Redacted-path observation', priority: 'P2', severity: 'Medium', confidence: 'High' }],
  }), { agent: 'naru' }, { spawn: redacted.spawn });
  assert.equal(redactedResult.ok, false);
  assert.match(redactedResult.error, /unpostable/);
  assert.equal(redacted.calls.some(call => call.argv.includes('POST')), false);
});

test('comment-only and informational select-state policies stay COMMENT', async () => {
  for (const [index, submissionPolicy] of ['comment-only', 'select-state'].entries()) {
    const head = `4${index}`.repeat(20);
    let posted = {} as PostedReview;
    const { spawn } = fakeSpawn([
      ...snapshotHandlers({ meta: pullMeta(head) }),
      { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
        posted = parsePostedReview(options);
        return response({ id: 440 + index });
      } },
    ]);
    const result = await postReview(
      reviewInputV3({ head, submissionPolicy, conclusion: 'informational' }),
      { agent: 'naru' }, { spawn },
    );
    assert.equal(result.ok, true, result.error);
    assert.equal(posted.event, 'COMMENT');
  }
});

test('each submission authorization policy derives only events in its exact allowed set', async () => {
  const blocker = { path: 'src/index.js', body: 'Eligible blocker', priority: 'P1', severity: 'High', confidence: 'High' };
  const cases = [
    { seed: '81', policy: 'comment-only', conclusion: 'clear', findings: [], expected: 'COMMENT' },
    { seed: '82', policy: 'comment-only', conclusion: 'blocking', findings: [blocker], expected: 'COMMENT' },
    { seed: '83', policy: 'approve-if-clear', conclusion: 'blocking', findings: [blocker], expected: 'COMMENT' },
    { seed: '84', policy: 'request-changes-if-blocked', conclusion: 'clear', findings: [], expected: 'COMMENT' },
    { seed: '85', policy: 'select-state', conclusion: 'clear', findings: [], expected: 'APPROVE' },
    { seed: '86', policy: 'select-state', conclusion: 'blocking', findings: [blocker], expected: 'REQUEST_CHANGES' },
  ];
  const allowed: Record<string, Set<string>> = {
    'comment-only': new Set(['COMMENT']),
    'approve-if-clear': new Set(['COMMENT', 'APPROVE']),
    'request-changes-if-blocked': new Set(['COMMENT', 'REQUEST_CHANGES']),
    'select-state': new Set(['COMMENT', 'APPROVE', 'REQUEST_CHANGES']),
  };
  for (const item of cases) {
    const head = item.seed.repeat(20);
    let posted = {} as PostedReview;
    const { spawn } = fakeSpawn([
      ...snapshotHandlers({ meta: pullMeta(head) }),
      { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
        posted = parsePostedReview(options);
        return response({ id: Number(item.seed) });
      } },
    ]);
    const result = await postReview(reviewInputV3({
      head, submissionPolicy: item.policy, conclusion: item.conclusion, findings: item.findings,
    }), { agent: 'naru' }, { spawn });
    assert.equal(result.ok, true, result.error);
    assert.equal(posted.event, item.expected);
    assert.equal(requiredProperty(allowed, item.policy).has(posted.event), true);
    assert.equal(result.data.submissionPolicy, item.policy);
  }
});

test('automatic publication awaits a durable marker, binds the head and serializes duplicate callers', async () => {
  const number = 810;
  const files = Array.from({ length: 201 }, (_, i) => changedFile(`src/${i}.js`));
  const payload = validateReviewPayload(reviewInputV3({ number, files, submissionPolicy: 'select-state', conclusion: 'clear' }));
  assert.equal(payload.schemaVersion, 5);
  payload.objectiveAssessment = { ...payload.objectiveAssessment, status: 'met', confidence: 'High' };
  const fake = fakeSpawn([
    ...snapshotHandlers({ number, files, meta: pullMeta(HEAD, BASE, files.length, number) }),
    { match: argv => argv.includes('POST'), reply: (_, options) => response({ id: 810, user: { login: 'viewer' },
      state: 'APPROVED', ...parsePostedReview(options) }) },
  ]);
  const saved: string[] = [];
  const publish = () => publishReview(payload, 'Viewer', async marker => {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fake.calls.at(-1)?.argv[4], 'user');
    saved.push(marker);
  }, fake.spawn);
  const results = await Promise.all([publish(), publish()]);
  assert.deepEqual(results.map(result => result.status), ['posted', 'posted'], JSON.stringify(results));
  const posts = fake.calls.filter(call => call.argv.includes('POST'));
  assert.equal(posts.length, 1);
  const posted = parsePostedReview(posts[0]!.options);
  assert.deepEqual(saved, [reviewMarker(posted.body)]);
  assert.equal(posted.commit_id, HEAD);
  assert.equal(posted.event, 'APPROVE');
});

test('automatic publishing protects pending reviews, unsupported findings and unverified approvals', async () => {
  const number = 845;
  for (const scenario of ['pending', 'minor', 'stale location', 'unverified']) {
    const reviews = scenario === 'pending' ? [{ id: 33, state: 'PENDING', user: { login: 'viewer' }, body: 'Private draft' }] : [];
    const payload = validateReviewPayload(scenario === 'unverified'
      ? reviewInputV3({ number, submissionPolicy: 'select-state', conclusion: 'clear' }) : reviewInput({ number, reviews }));
    assert.equal(payload.schemaVersion, 5);
    if (scenario === 'minor') payload.findings[0]!.priority = 'P3';
    if (scenario === 'stale location') payload.findings[0]!.line = 999;
    const fake = fakeSpawn(snapshotHandlers({ number, reviews, meta: pullMeta(HEAD, BASE, 1, number) }));
    let saved = false;
    const receipt = await publishReview(payload, 'viewer', async () => { saved = true; }, fake.spawn);
    assert.equal(receipt.status, 'held', scenario);
    assert.equal(saved, false, scenario);
    assert.ok(!fake.calls.some(call => call.argv.includes('POST')));
  }
});

test('duplicate findings emit once and a pending POST response is never a delivery receipt', async () => {
  const number = 846;
  const payload = validateReviewPayload(reviewInput({ number }));
  assert.equal(payload.schemaVersion, 5);
  payload.findings.push({ ...payload.findings[0]! });
  const fake = fakeSpawn([
    { match: argv => argv.includes('--slurp'), reply: response([[]]) },
    ...snapshotHandlers({ number, meta: pullMeta(HEAD, BASE, 1, number) }),
    { match: argv => argv.includes('POST'), reply: (_, options) => response({ id: 846, user: { login: 'viewer' },
      state: 'PENDING', ...parsePostedReview(options) }) },
  ]);
  const receipt = await publishReview(payload, 'viewer', async () => {}, fake.spawn);
  assert.equal(receipt.status, 'unknown', JSON.stringify(receipt));
  const posts = fake.calls.filter(call => call.argv.includes('POST'));
  assert.equal(posts.length, 1);
  assert.equal(parsePostedReview(posts[0]!.options).comments.length, 1);
});

test('automatic publication holds limited, draft, stale, switched-account and unrecorded reviews', async () => {
  const number = 811;
  for (const scenario of ['limited', 'draft', 'stale', 'switched', 'storage']) {
    const draft = scenario === 'draft';
    const payload = validateReviewPayload(reviewInput({ number, metaOverrides: { draft }, degraded: scenario === 'limited' }));
    assert.equal(payload.schemaVersion, 5);
    let logins = 0, saves = 0;
    const fake = fakeSpawn([
      { match: argv => argv[4] === 'user', reply: () => response({ login: ++logins === 2 && scenario === 'switched' ? 'other' : 'viewer' }) },
      ...snapshotHandlers({ number, meta: pullMeta(scenario === 'stale' ? BASE : HEAD, BASE, 1, number, { draft }) }),
    ]);
    const result = await publishReview(payload, 'viewer', async () => { saves++; throw new Error('disk full'); }, fake.spawn);
    assert.equal(result.status, 'held', scenario);
    assert.equal(saves, scenario === 'storage' ? 1 : 0, scenario);
    if (scenario === 'switched') assert.equal(logins, 2);
    assert.ok(!fake.calls.some(call => call.argv.includes('POST')));
  }
});

test('automatic self-review only comments on new findings and reconciles lost responses without retrying', async () => {
  const number = 812;
  const metaOverrides = { author: 'Viewer' };
  const payload = validateReviewPayload(reviewInput({ number, metaOverrides }));
  assert.equal(payload.schemaVersion, 5);
  payload.submissionPolicy = 'select-state';
  payload.conclusion = 'blocking';
  let marker = '';
  let pages: unknown = [];
  const fake = fakeSpawn([
    { match: argv => argv.includes('--paginate') && argv.includes('--slurp'), reply: () => response(pages, pages !== null) },
    ...snapshotHandlers({ number, meta: pullMeta(HEAD, BASE, 1, number, metaOverrides) }),
    { match: argv => argv.includes('POST'), reply: response('lost response', false) },
  ]);
  const save = async (value: string) => { marker = value; };
  assert.equal((await publishReview({ ...payload, findings: [], conclusion: 'clear' }, 'viewer', save, fake.spawn)).status, 'held');
  assert.equal(marker, '');
  assert.equal((await publishReview(payload, 'viewer', save, fake.spawn)).status, 'unknown');
  const post = parsePostedReview(fake.calls.find(call => call.argv.includes('POST'))!.options);
  assert.equal(post.event, 'COMMENT');
  assert.equal(reviewMarker(post.body), marker);
  const target = { ...payload.target, headSha: HEAD };
  const reconcile = () => reconcileReview(target, 'viewer', marker, fake.spawn);
  const receipt = { id: 123, user: { login: 'Viewer' }, commit_id: HEAD, body: post.body, state: 'COMMENTED' };
  const others = Array.from({ length: 100 }, (_, id) => ({ ...receipt, id: id + 1, user: { login: 'other' } }));
  const mismatches = [{ ...receipt, commit_id: BASE }, { ...receipt, body: `quoted\n${marker}` },
    ...['PENDING', 'pending', undefined].map(state => ({ ...receipt, state }))];
  for (pages of [null, [others, mismatches], [[receipt, receipt]]]) assert.equal((await reconcile()).status, 'unknown');
  pages = [others, [...mismatches, receipt]];
  assert.equal((await reconcile()).status, 'posted');
  assert.equal(fake.calls.filter(call => call.argv.includes('POST')).length, 1);
});

test('concurrent identical review posts serialize and use the process-local success record', async () => {
  const head = 'e'.repeat(40);
  const postStarted = deferred();
  const releasePost = deferred();
  let postCalls = 0;
  const { spawn } = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head) }),
    {
      match: (argv) => argv.includes('POST'),
      reply: async () => {
        postCalls += 1;
        postStarted.resolve();
        await releasePost.promise;
        return response({ id: 201, html_url: 'review-201' });
      },
    },
  ]);
  const input = reviewInput({ head });
  const first = postReview(input, { agent: 'naru' }, { spawn });
  const second = postReview(input, { agent: 'naru' }, { spawn });

  await postStarted.promise;
  assert.equal(postCalls, 1);
  releasePost.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.data.posted, true);
  assert.equal(secondResult.data.posted, false);
  assert.equal(secondResult.data.reason, 'alreadyPosted');
  assert.equal(secondResult.data.reviewId, 201);
  assert.equal(postCalls, 1);
});

test('concurrent differing review posts on one head refuse the second digest', async () => {
  const head = 'f'.repeat(40);
  const postStarted = deferred();
  const releasePost = deferred();
  let postCalls = 0;
  const { spawn } = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head) }),
    {
      match: (argv) => argv.includes('POST'),
      reply: async () => {
        postCalls += 1;
        postStarted.resolve();
        await releasePost.promise;
        return response({ id: 202 });
      },
    },
  ]);
  const first = postReview(reviewInput({ head, body: 'first result' }), { agent: 'naru' }, { spawn });
  const second = postReview(reviewInput({ head, body: 'different result' }), { agent: 'naru' }, { spawn });

  await postStarted.promise;
  releasePost.resolve();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.ok, true, firstResult.error);
  assert.equal(secondResult.ok, false);
  assert.match(secondResult.error, /different Naru review/);
  assert.equal(postCalls, 1);
});

test('review post lock releases after a snapshot failure', async () => {
  const head = '0'.repeat(40);
  let metadataCalls = 0;
  let postCalls = 0;
  const { spawn } = fakeSpawn([
    ...snapshotHandlers({
      meta: pullMeta(head),
      metadataReply: () => {
        metadataCalls += 1;
        return metadataCalls === 1 ? response('temporary failure', false) : response(pullMeta(head));
      },
    }),
    { match: (argv) => argv.includes('POST'), reply: () => {
      postCalls += 1;
      return response({ id: 203 });
    } },
  ]);
  const input = reviewInput({ head });
  const [failed, succeeded] = await Promise.all([
    postReview(input, { agent: 'naru' }, { spawn }),
    postReview(input, { agent: 'naru' }, { spawn }),
  ]);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /snapshot failed/);
  assert.equal(succeeded.ok, true, succeeded.error);
  assert.equal(postCalls, 1);
});

test('different pull request keys can post concurrently', { timeout: 1000 }, async () => {
  const head = 'd'.repeat(40);
  const bothPostsStarted = deferred();
  let started = 0;
  const { spawn } = fakeSpawn([
    ...snapshotHandlers({ number: 50, meta: pullMeta(head, BASE, 1, 50) }),
    ...snapshotHandlers({ number: 51, meta: pullMeta(head, BASE, 1, 51) }),
    {
      match: (argv) => argv.includes('POST'),
      reply: async (argv) => {
        started += 1;
        if (started === 2) bothPostsStarted.resolve();
        await bothPostsStarted.promise;
        return response({ id: has(argv, '/50/') ? 250 : 251 });
      },
    },
  ]);
  const results = await Promise.all([
    postReview(reviewInput({ number: 50, head }), { agent: 'naru' }, { spawn }),
    postReview(reviewInput({ number: 51, head }), { agent: 'naru' }, { spawn }),
  ]);
  assert.equal(started, 2);
  assert.ok(results.every((result) => result.ok), results.map((result) => result.error).join('\n'));
});

test('orchestrator caller posts through the same fixed one-POST path', async () => {
  const head = '1'.repeat(40);
  const { spawn, calls } = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head) }),
    { match: (argv) => argv.includes('POST'), reply: response({ id: 100 }) },
  ]);
  const result = await postReview(reviewInput({ head }), { agent: 'naru' }, { spawn });
  assert.equal(result.ok, true, result.error);
  assert.equal(calls.filter((call) => call.argv.includes('POST')).length, 1);
});

test('post tool rejects head and feedback drift', async () => {
  const expectedHead = '6'.repeat(40);
  const otherHead = 'd'.repeat(40);
  const headDrift = fakeSpawn(snapshotHandlers({ meta: pullMeta(otherHead) }));
  assert.match((await postReview(reviewInput({ head: expectedHead }), { agent: 'naru' }, { spawn: headDrift.spawn })).error, /(?:head SHA|headSha) mismatch/);

  const feedbackHead = '7'.repeat(40);
  const comments = [{ id: 10, body: 'new feedback', updated_at: 'now' }];
  const feedbackDrift = fakeSpawn(snapshotHandlers({ meta: pullMeta(feedbackHead), issueComments: comments }));
  assert.match((await postReview(reviewInput({ head: feedbackHead }), { agent: 'naru' }, { spawn: feedbackDrift.spawn })).error, /(?:feedback digest|feedbackDigest) mismatch/);
});

test('PR title and description participate in snapshot freshness', async () => {
  const meta = pullMeta();
  assert.notEqual(
    digestSnapshot(meta, [changedFile()], [], [], []),
    digestSnapshot({ ...meta, body: 'Materially changed description' }, [changedFile()], [], [], []),
  );
  assert.notEqual(
    digestSnapshot(meta, [changedFile()], [], [], []),
    digestSnapshot({ ...meta, title: 'Materially changed title' }, [changedFile()], [], [], []),
  );

  const head = '53'.repeat(20);
  const initialDrift = fakeSpawn(snapshotHandlers({
    meta: pullMeta(head, BASE, 1, 42, { body: 'Changed before posting' }),
  }));
  const initialResult = await postReview(
    reviewInputV3({ head }), { agent: 'naru' }, { spawn: initialDrift.spawn },
  );
  assert.match(initialResult.error, /(?:feedback digest|feedbackDigest) mismatch/);
  assert.equal(initialDrift.calls.some((call) => call.argv.includes('POST')), false);

  const finalHead = '54'.repeat(20);
  let metadataCalls = 0;
  const finalDrift = fakeSpawn(snapshotHandlers({
    metadataReply: () => response(pullMeta(finalHead, BASE, 1, 42, {
      body: metadataCalls++ < 2 ? 'Description' : 'Changed during final validation',
    })),
  }));
  const finalResult = await postReview(
    reviewInputV3({ head: finalHead }), { agent: 'naru' }, { spawn: finalDrift.spawn },
  );
  assert.match(finalResult.error, /(?:final snapshot feedback digest|file batch manifest identity|bounded manifest feedbackDigest) mismatch/);
  assert.equal(finalDrift.calls.some((call) => call.argv.includes('POST')), false);
});

test('post tool refuses final head and feedback drift without POST', async () => {
  const head = '8'.repeat(40);
  const movedHead = '9'.repeat(40);
  let metadataCalls = 0;
  const headDrift = fakeSpawn(snapshotHandlers({
    metadataReply: () => response(pullMeta((metadataCalls++ < 2) ? head : movedHead)),
  }));
  const headResult = await postReview(reviewInput({ head }), { agent: 'naru' }, { spawn: headDrift.spawn });
  assert.equal(headResult.ok, false);
  assert.match(headResult.error, /(?:final snapshot head SHA|file batch manifest identity|bounded manifest headSha) mismatch/);
  assert.equal(headDrift.calls.filter((call) => call.argv.includes('POST')).length, 0);

  const feedbackHead = 'c'.repeat(40);
  let issueCalls = 0;
  const finalFeedback = [{ id: 20, body: 'late feedback', updated_at: 'later' }];
  const feedbackDrift = fakeSpawn([
    {
      match: (argv) => argv[3] === 'GET' && has(argv, 'issues/42/comments'),
      reply: argv => {
        const items = issueCalls++ === 0 ? [] : finalFeedback;
        return response(has(argv, '?per_page=100&page=') ? items : [items]);
      },
    },
    ...snapshotHandlers({ meta: pullMeta(feedbackHead) }),
  ]);
  const feedbackResult = await postReview(reviewInput({ head: feedbackHead }), { agent: 'naru' }, { spawn: feedbackDrift.spawn });
  assert.equal(feedbackResult.ok, false);
  assert.match(feedbackResult.error, /(?:final snapshot feedback digest|file batch manifest identity|bounded manifest feedbackDigest) mismatch/);
  assert.equal(feedbackDrift.calls.filter((call) => call.argv.includes('POST')).length, 0);
});

test('post tool refuses final patch-evidence and pull-state drift without POST', async () => {
  const head = '51'.repeat(20);
  let evidenceCalls = 0;
  const evidenceDrift = fakeSpawn([
    {
      match: (argv) => argv[3] === 'GET' && has(argv, 'pulls/42/files'),
      reply: argv => {
        const jq = argv[argv.indexOf('--jq') + 1] ?? '';
        const file = jq.includes('patch_base64') && evidenceCalls++ > 0
          ? { ...changedFile(), patch: undefined } : changedFile();
        if (jq.includes('patch_base64')) {
          const patch = file.patch ?? null;
          return response([{ ...file, patch_bytes: patch === null ? 0 : Buffer.byteLength(patch), patch_oversized: false,
            patch_base64: patch === null ? null : Buffer.from(patch).toString('base64') }]);
        }
        return response([{ filename: file.filename, status: file.status, sha: file.sha,
          additions: file.additions, deletions: file.deletions, changes: file.changes }]);
      },
    },
    ...snapshotHandlers({ meta: pullMeta(head) }),
  ]);
  const evidenceResult = await postReview(
    reviewInputV3({ head }), { agent: 'naru' }, { spawn: evidenceDrift.spawn },
  );
  assert.match(evidenceResult.error, /(?:review evidence.*changed|evidence digest mismatch|file batch digest mismatch)/);
  assert.equal(evidenceDrift.calls.some((call) => call.argv.includes('POST')), false);

  const stateHead = '52'.repeat(20);
  let metadataCalls = 0;
  const stateDrift = fakeSpawn(snapshotHandlers({
    metadataReply: () => response(pullMeta(stateHead, BASE, 1, 42, { draft: metadataCalls++ >= 2 })),
  }));
  const stateResult = await postReview(
    reviewInputV3({ head: stateHead }), { agent: 'naru' }, { spawn: stateDrift.spawn },
  );
  assert.match(stateResult.error, /(?:state changed|compact manifest changed)/);
  assert.equal(stateDrift.calls.some((call) => call.argv.includes('POST')), false);
});

test('post tool drops invalid inline locations', async () => {
  const head = '2'.repeat(40);
  let posted = {} as PostedReview;
  const { spawn } = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head) }),
    { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
      posted = parsePostedReview(options);
      return response({ id: 5 });
    } },
  ]);
  const input = reviewInput({ head, comments: [
    { path: 'src/index.js', line: 1, side: 'RIGHT', body: 'valid', priority: 'P1', severity: 'High', confidence: 'High' },
    { path: 'src/index.js', line: 999, side: 'RIGHT', body: 'invalid', priority: 'P2', severity: 'Medium', confidence: 'Medium' },
  ] });
  const result = await postReview(input, { agent: 'naru' }, { spawn });
  assert.equal(result.ok, true, result.error);
  assert.equal(posted.comments.length, 1);
  assert.equal(result.data.droppedComments.length, 1);
});

test('post tool refuses a prior marker after same-head feedback identity changes', async () => {
  const head = '3'.repeat(40);
  let firstPost = {} as PostedReview;
  const first = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head) }),
    { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
      firstPost = parsePostedReview(options);
      return response({ id: 8 });
    } },
  ]);
  const firstResult = await postReview(reviewInput({ head }), { agent: 'naru' }, { spawn: first.spawn });
  assert.equal(firstResult.ok, true, firstResult.error);
  const marker = reviewMarker(firstPost.body);
  const existingReview = [{ id: 8, commit_id: head, body: marker, html_url: 'review-url', user: { login: 'viewer' } }];
  const same = fakeSpawn(snapshotHandlers({ meta: pullMeta(head), reviews: existingReview }));
  const sameInput = reviewInput({ head, reviews: existingReview });
  const sameResult = await postReview(sameInput, { agent: 'naru' }, { spawn: same.spawn });
  assert.equal(sameResult.ok, false);
  assert.match(sameResult.error, /different Naru review/);
  assert.equal(same.calls.some(call => call.argv.includes('POST')), false);

  const conflictReview = [{
    id: 9,
    commit_id: head,
    body: marker.replace(/digest=[0-9a-f]{64}/, `digest=${'f'.repeat(64)}`),
    user: { login: 'viewer' },
  }];
  const conflict = fakeSpawn(snapshotHandlers({ meta: pullMeta(head), reviews: conflictReview }));
  const conflictInput = reviewInput({ head, reviews: conflictReview });
  const conflictResult = await postReview(conflictInput, { agent: 'naru' }, { spawn: conflict.spawn });
  assert.equal(conflictResult.ok, false);
  assert.match(conflictResult.error, /different Naru review/);
});

test('v5 dedupe binds same-head reviews to base and evidence identities', async () => {
  const cases: Array<[string, (head: string) => TestReviewInput, (head: string) => SpawnHandler[]]> = [
    ['35', head => reviewInput({ head, base: 'a1'.repeat(20) }), head => snapshotHandlers({ meta: pullMeta(head, 'a1'.repeat(20)) })],
    ['36', head => {
      const files = [changedFile('src/index.js', '@@ -1 +1 @@\n-before\n+after')];
      return reviewInput({ head, files });
    }, head => {
      const files = [changedFile('src/index.js', '@@ -1 +1 @@\n-before\n+after')];
      return snapshotHandlers({ meta: pullMeta(head), files });
    }],
  ];
  for (const [seed, changedInput, changedHandlers] of cases) {
    const head = seed.repeat(20);
    const initial = fakeSpawn([
      ...snapshotHandlers({ meta: pullMeta(head) }),
      { match: argv => argv.includes('POST'), reply: response({ id: Number.parseInt(seed, 16) }) },
    ]);
    const initialResult = await postReview(reviewInput({ head }), { agent: 'naru' }, { spawn: initial.spawn });
    assert.equal(initialResult.ok, true, initialResult.error);

    const changed = fakeSpawn(changedHandlers(head));
    const changedResult = await postReview(changedInput(head), { agent: 'naru' }, { spawn: changed.spawn });
    assert.equal(changedResult.ok, false);
    assert.match(changedResult.error, /different Naru review/);
    assert.equal(changed.calls.some(call => call.argv.includes('POST')), false);
  }
});

test('v5 dedupe identity binds profile, output mode, and objective assessment', async () => {
  const head = '34'.repeat(20);
  const initialInput = reviewInputV3({ head, findings: [], conclusion: 'informational' });
  const initial = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head) }),
    { match: argv => argv.includes('POST'), reply: response({ id: 340 }) },
  ]);
  assert.equal((await postReview(initialInput, { agent: 'naru' }, { spawn: initial.spawn })).ok, true);

  const changed = reviewInputV3({ head, findings: [], conclusion: 'clear' });
  changed.reviewResult.reviewProfile = 'release-critical';
  changed.reviewResult.outputMode = 'concise';
  changed.reviewResult.objectiveAssessment = {
    source: 'pull-request', status: 'met', confidence: 'High', summary: 'Objective met.', rationale: 'Manifest evidence supports it.',
  };
  const changedFake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head) }));
  const result = await postReview(changed, { agent: 'naru' }, { spawn: changedFake.spawn });
  assert.equal(result.ok, false);
  assert.match(result.error, /different Naru review/);
  assert.equal(changedFake.calls.some(call => call.argv.includes('POST')), false);
});

test('v5 dedupe binds provenance digests and canonicalizes declaration ordering', async () => {
  const head = '37'.repeat(20);
  const files = [changedFile('src/index.js'), changedFile('src/other.js')];
  const reviews = [{ id: 71, state: 'COMMENTED', commit_id: head, body: 'prior feedback', user: { login: 'reviewer' } }];
  const issueComments = [{ id: 72, body: 'issue feedback', user: { login: 'reviewer' } }];
  const input = reviewInput({ head, files, reviews, issueComments, comments: [] });
  const identity = {
    owner: 'owner', repo: 'repo', number: 42,
    baseSha: input.reviewResult.snapshot.baseSha,
    diffBaseSha: input.reviewResult.snapshot.diffBaseSha,
    headOwner: HEAD_OWNER,
    headRepo: HEAD_REPO,
    headSha: input.reviewResult.snapshot.headSha,
    snapshotId: input.reviewResult.snapshot.id,
    feedbackDigest: input.reviewResult.snapshot.feedbackDigest,
    evidenceDigest: input.reviewResult.snapshot.evidenceDigest,
  };
  input.reviewResult.coverage.fileBatches = files.map(file => ({
    paths: [file.filename],
    batchDigest: digestRawFileBatch(identity, [file.filename], [file]),
  }));
  input.reviewResult.coverage.recoveryBatches = files.map(file => ({
    paths: [file.filename],
    recoveryBatchDigest: digestRecoveryBatch(identity, [file.filename], [evidenceFile(file)]),
  }));
  const initial = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files, reviews, issueComments }),
    { match: argv => argv.includes('POST'), reply: response({ id: 73 }) },
  ]);
  assert.equal((await postReview(input, { agent: 'naru' }, { spawn: initial.spawn })).ok, true);

  const reordered = structuredClone(input);
  reordered.reviewResult.coverage.fileBatches.reverse();
  reordered.reviewResult.coverage.recoveryBatches.reverse();
  reordered.reviewResult.coverage.feedbackPages.reverse();
  const identical = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files, reviews, issueComments }));
  const identicalResult = await postReview(reordered, { agent: 'naru' }, { spawn: identical.spawn });
  assert.equal(identicalResult.ok, true, identicalResult.error);
  assert.equal(identicalResult.data.reason, 'alreadyPosted');
  assert.equal(identical.calls.some(call => call.argv.includes('POST')), false);

  const repartitioned = reviewInput({ head, files, reviews, issueComments, comments: [] });
  const changed = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files, reviews, issueComments }));
  const changedResult = await postReview(repartitioned, { agent: 'naru' }, { spawn: changed.spawn });
  assert.equal(changedResult.ok, false);
  assert.match(changedResult.error, /different Naru review/);
  assert.equal(changed.calls.some(call => call.argv.includes('POST')), false);
});

test('v5 dedupe canonicalizes semantically identical coverage ledger ordering', async () => {
  const head = '38'.repeat(20);
  const files = [changedFile('src/index.js'), changedFile('src/other.js')];
  const input = reviewInput({ head, files, comments: [] });
  const initial = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }),
    { match: argv => argv.includes('POST'), reply: response({ id: 74 }) },
  ]);
  assert.equal((await postReview(input, { agent: 'naru' }, { spawn: initial.spawn })).ok, true);

  const reordered = structuredClone(input);
  reordered.reviewResult.coverage.ledger.reverse();
  const repeated = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }));
  const repeatedResult = await postReview(reordered, { agent: 'naru' }, { spawn: repeated.spawn });
  assert.equal(repeatedResult.ok, true, repeatedResult.error);
  assert.equal(repeatedResult.data.reason, 'alreadyPosted');
  assert.equal(repeated.calls.some(call => call.argv.includes('POST')), false);
});

test('v5 dedupe binds coverage ledger status, evidence, and reason', async () => {
  const head = '39'.repeat(20);
  const files = [changedFile('src/index.js')];
  const input = reviewInput({ head, files, comments: [] });
  requiredAt(input.reviewResult.coverage.ledger, 0).note = 'initial review rationale';
  const initial = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head), files }),
    { match: argv => argv.includes('POST'), reply: response({ id: 75 }) },
  ]);
  assert.equal((await postReview(input, { agent: 'naru' }, { spawn: initial.spawn })).ok, true);

  const variants: Array<(ledger: TestCoverageEntry) => void> = [
    ledger => { ledger.status = 'blocked'; },
    ledger => { ledger.evidence = 'alternate'; },
    ledger => { ledger.note = 'materially changed rationale'; },
  ];
  for (const mutate of variants) {
    const changedInput = structuredClone(input);
    const changedLedger = requiredAt(changedInput.reviewResult.coverage.ledger, 0);
    mutate(changedLedger);
    if (changedLedger.status !== 'reviewed'
      || changedLedger.evidence !== 'current-patch') {
      changedInput.reviewResult.submissionMode = 'limited';
    }
    const changed = fakeSpawn(snapshotHandlers({ meta: pullMeta(head), files }));
    const result = await postReview(changedInput, { agent: 'naru' }, { spawn: changed.spawn });
    assert.equal(result.ok, false);
    assert.match(result.error, /different Naru review/);
    assert.equal(changed.calls.some(call => call.argv.includes('POST')), false);
  }
});

test('post tool ignores marker-shaped text from another GitHub actor', async () => {
  const head = '4'.repeat(40);
  const foreignReview = [{
    id: 10,
    commit_id: head,
    body: `<!-- naru-review:owner/repo#42 head=${head} digest=${'f'.repeat(64)} -->`,
    user: { login: 'someone-else' },
  }];
  const { spawn } = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head), reviews: foreignReview }),
    { match: (argv) => argv.includes('POST'), reply: response({ id: 11 }) },
  ]);
  const result = await postReview(
    reviewInput({ head, reviews: foreignReview }),
    { agent: 'naru' },
    { spawn },
  );
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.posted, true);
});

test('ambiguous POST is never retried', async () => {
  const head = '5'.repeat(40);
  let postCalls = 0;
  const { spawn } = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head) }),
    { match: (argv) => argv.includes('POST'), reply: () => {
      postCalls += 1;
      return response('gateway timeout', false);
    } },
  ]);
  const result = await postReview(reviewInput({ head }), { agent: 'naru' }, { spawn });
  assert.equal(result.ok, false);
  assert.match(result.error, /outcomeUnknown/);
  assert.equal(result.postAttempted, true);
  assert.equal(result.correctable, false);
  assert.equal(result.outcomeUnknown, true);
  const priorUnknown = await postReview(reviewInput({ head }), { agent: 'naru' }, { spawn });
  assert.match(priorUnknown.error, /prior in-process POST attempt/);
  assert.equal(priorUnknown.postAttempted, false);
  assert.equal(priorUnknown.correctable, false);
  assert.equal(priorUnknown.outcomeUnknown, true);
  assert.equal(postCalls, 1);
});

test('ambiguous formal review POSTs are attempted exactly once and remain terminal', async () => {
  const cases = [
    {
      head: '61'.repeat(20), policy: 'approve-if-clear', conclusion: 'clear', findings: [], event: 'APPROVE',
    },
    {
      head: '62'.repeat(20), policy: 'request-changes-if-blocked', conclusion: 'blocking',
      findings: [{ path: 'src/index.js', body: 'Blocker', priority: 'P1', severity: 'High', confidence: 'High' }],
      event: 'REQUEST_CHANGES',
    },
  ];
  for (const item of cases) {
    let postedEvent;
    let postCalls = 0;
    const { spawn } = fakeSpawn([
      ...snapshotHandlers({ meta: pullMeta(item.head) }),
      { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
        postCalls += 1;
        postedEvent = parsePostedReview(options).event;
        return response('ambiguous failure', false);
      } },
    ]);
    const input = reviewInputV3({
      head: item.head, submissionPolicy: item.policy, conclusion: item.conclusion, findings: item.findings,
    });
    const first = await postReview(input, { agent: 'naru' }, { spawn });
    const second = await postReview(input, { agent: 'naru' }, { spawn });
    assert.equal(postedEvent, item.event);
    assert.equal(first.outcomeUnknown, true);
    assert.equal(first.postAttempted, true);
    assert.equal(second.outcomeUnknown, true);
    assert.equal(second.postAttempted, false);
    assert.equal(postCalls, 1);
  }
});

test('OpenCode wrappers expose one input schema and return JSON text', async () => {
  for (const tool of [gitReadTool, githubReadTool, githubPostReviewTool]) {
    assert.deepEqual(Object.keys(tool.args), ['input']);
    assert.equal((tool.args.input as JsonSchemaNode).type, 'object');
    assert.equal(typeof tool.execute, 'function');
  }
  const gitResult = await gitReadTool.execute(
    { input: { operation: 'status', unknown: true } } as unknown as Parameters<typeof gitReadTool.execute>[0],
    { directory: '/tmp/repo' },
  );
  assert.equal(typeof gitResult, 'string');
  assert.equal(JSON.parse(gitResult).ok, false);
  const postResult = await githubPostReviewTool.execute(
    { input: reviewInput() } as unknown as Parameters<typeof githubPostReviewTool.execute>[0],
    { agent: 'wrong' },
  );
  assert.equal(typeof postResult, 'string');
  assert.match(JSON.parse(postResult).error, /identity/);
});

test('post tool schema exposes the exact nested review contract and aliases', () => {
  const reviewSchema = (githubPostReviewTool.args.input as JsonSchemaNode).properties.reviewResult;
  assert.ok(reviewSchema);
  assert.deepEqual(reviewSchema.required, [
    'schemaVersion', 'target', 'snapshot', 'coverage', 'submissionMode', 'summary', 'submissionPolicy',
    'reviewProfile', 'outputMode', 'objectiveAssessment', 'conclusion', 'findings',
  ]);
  assert.equal(reviewSchema.additionalProperties, false);
  const targetSchema = requiredProperty(reviewSchema.properties, 'target');
  const snapshotSchema = requiredProperty(reviewSchema.properties, 'snapshot');
  const coverageSchema = requiredProperty(reviewSchema.properties, 'coverage');
  const findingsSchema = requiredProperty(reviewSchema.properties, 'findings');
  const submissionPolicySchema = requiredProperty(reviewSchema.properties, 'submissionPolicy');
  const submissionModeSchema = requiredProperty(reviewSchema.properties, 'submissionMode');
  const objectiveSchema = requiredProperty(reviewSchema.properties, 'objectiveAssessment');
  assert.deepEqual(Object.keys(targetSchema.properties), ['owner', 'repo', 'pullNumber', 'number']);
  assert.deepEqual(targetSchema.required, ['owner', 'repo']);
  assert.deepEqual(Object.keys(snapshotSchema.properties), [
    'id', 'snapshotId', 'baseSha', 'diffBaseSha', 'headOwner', 'headRepo', 'headSha', 'feedbackDigest', 'evidenceDigest', 'warnings',
  ]);
  assert.deepEqual(snapshotSchema.required, [
    'baseSha', 'diffBaseSha', 'headOwner', 'headRepo', 'headSha', 'feedbackDigest', 'evidenceDigest', 'warnings',
  ]);
  assert.match(targetSchema.description, /exactly one of pullNumber or number/);
  assert.match(requiredProperty(targetSchema.properties, 'pullNumber').description, /exactly one/);
  assert.match(requiredProperty(targetSchema.properties, 'number').description, /exactly one/);
  assert.match(snapshotSchema.description, /exactly one of id or snapshotId/);
  assert.match(requiredProperty(snapshotSchema.properties, 'id').description, /exactly one/);
  assert.match(requiredProperty(snapshotSchema.properties, 'snapshotId').description, /exactly one/);
  assert.equal(targetSchema.oneOf, undefined);
  assert.equal(snapshotSchema.oneOf, undefined);
  assert.deepEqual(coverageSchema.required, [
    'ledger', 'fileBatches', 'recoveryBatches', 'feedbackPages', 'feedbackAcknowledged', 'feedbackDigest',
  ]);
  assert.deepEqual(requiredProperty(coverageSchema.properties, 'ledger').items.required, ['path', 'status', 'evidence']);
  assert.deepEqual(requiredProperty(coverageSchema.properties, 'fileBatches').items.required, ['paths', 'batchDigest']);
  assert.deepEqual(requiredProperty(coverageSchema.properties, 'recoveryBatches').items.required, ['paths', 'recoveryBatchDigest']);
  assert.deepEqual(requiredProperty(coverageSchema.properties, 'feedbackPages').items.required, ['kind', 'page', 'pageDigest']);
  assert.deepEqual(requiredProperty(reviewSchema.properties, 'schemaVersion').enum, [5]);
  assert.deepEqual(findingsSchema.items.required, ['body', 'priority', 'severity', 'confidence']);
  assert.match(findingsSchema.description, /path-level/);
  assert.match(submissionPolicySchema.description, /current-message authorization/);
  assert.match(submissionPolicySchema.description, /comment-only allows COMMENT/);
  assert.match(submissionModeSchema.description, /derived only from the current user request/);
  assert.deepEqual(objectiveSchema.required, ['source', 'status', 'confidence', 'summary', 'rationale']);
  const ownerSchema = requiredProperty(targetSchema.properties, 'owner');
  const repoSchema = requiredProperty(targetSchema.properties, 'repo');
  const ledgerSchema = requiredProperty(coverageSchema.properties, 'ledger');
  const fileBatchesSchema = requiredProperty(coverageSchema.properties, 'fileBatches');
  const recoveryBatchesSchema = requiredProperty(coverageSchema.properties, 'recoveryBatches');
  const feedbackPagesSchema = requiredProperty(coverageSchema.properties, 'feedbackPages');
  const pathSchema = requiredProperty(ledgerSchema.items.properties, 'path');
  assert.deepEqual({ min: ownerSchema.minLength, max: ownerSchema.maxLength }, { min: 1, max: 39 });
  assert.deepEqual({ min: repoSchema.minLength, max: repoSchema.maxLength }, { min: 1, max: 100 });
  assert.ok(ownerSchema.pattern && new RegExp(ownerSchema.pattern).test('safe-owner'));
  assert.ok(repoSchema.pattern && new RegExp(repoSchema.pattern).test('safe.repo'));
  assert.equal(pathSchema.maxLength, 4096);
  assert.ok(pathSchema.pattern && new RegExp(pathSchema.pattern).test('src/index.ts'));
  assert.equal(pathSchema.pattern && new RegExp(pathSchema.pattern).test('../secret'), false);
  assert.equal(pathSchema.pattern && new RegExp(pathSchema.pattern).test('.git/config'), false);
  assert.equal(requiredProperty(snapshotSchema.properties, 'warnings').maxItems, 100);
  assert.equal(ledgerSchema.maxItems, 3000);
  assert.equal(fileBatchesSchema.maxItems, 3000);
  assert.equal(recoveryBatchesSchema.maxItems, 3000);
  assert.equal(feedbackPagesSchema.maxItems, 3000);
  assert.equal(fileBatchesSchema.items.properties.paths?.maxItems, 100);
  assert.equal(fileBatchesSchema.items.properties.paths?.uniqueItems, true);
  assert.equal(findingsSchema.maxItems, 100);
  assert.deepEqual(
    { summary: requiredProperty(reviewSchema.properties, 'summary').maxLength, body: requiredProperty(findingsSchema.items.properties, 'body').maxLength },
    { summary: 8192, body: 32768 },
  );
  assert.equal(requiredProperty(ledgerSchema.items.properties, 'note').maxLength, 4096);
  assert.equal(requiredProperty(objectiveSchema.properties, 'summary').maxLength, 2048);
  assert.equal(requiredProperty(objectiveSchema.properties, 'rationale').maxLength, 4096);
  assert.equal(reviewSchema.properties.event, undefined);
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    assert.equal(Object.hasOwn(value, 'oneOf'), false);
    assert.equal(Object.hasOwn(value, 'not'), false);
    for (const nested of Object.values(value)) visit(nested);
  };
  visit(reviewSchema);
});

test('a pull snapshot from naru-github-read feeds the posting tool without renaming fields', async () => {
  // Regression: naru-github-read emits `number`/`snapshotId` while the posting
  // tool's canonical names are `pullNumber`/`id`. Carrying a snapshot straight
  // into a payload used to fail with "unknown fields: number".
  const snapshotShaped = {
    owner: 'sean35mm',
    repo: 'naru-opencode',
    number: 42,
    snapshotId: `naru-snap-${'a'.repeat(64)}`,
    baseSha: 'b'.repeat(40),
    headSha: 'c'.repeat(40),
    feedbackDigest: 'd'.repeat(64),
    complete: true,
    warnings: [],
  };
  const payload = {
    reviewResult: {
      schemaVersion: 2,
      target: { owner: snapshotShaped.owner, repo: snapshotShaped.repo, number: snapshotShaped.number },
      snapshot: {
        snapshotId: snapshotShaped.snapshotId,
        baseSha: snapshotShaped.baseSha,
        headSha: snapshotShaped.headSha,
        feedbackDigest: snapshotShaped.feedbackDigest,
        complete: true,
        warnings: [],
      },
      coverage: { complete: true, limitations: [] },
      body: 'Looks good.',
      inlineComments: [],
      skippedInlineComments: [],
    },
  };
  const validated = validateReviewPayload(payload);
  assert.equal(validated.target.number, 42);
  assert.equal(validated.snapshot.id, snapshotShaped.snapshotId);
});

test('honest non-material limitations in the bounded summary do not imply incomplete file coverage', async () => {
  // Regression: any non-empty limitations array blocked posting outright, so an
  // honest "did not run the browser suite" note silently killed the review.
  let posted = {} as PostedReview;
  const { spawn } = fakeSpawn([
    ...snapshotHandlers(),
    {
      match: (argv) => argv.includes('POST'),
      reply: (_argv, options) => {
        posted = parsePostedReview(options);
        return response({ id: 7, html_url: 'https://github.com/owner/repo/pull/42#pullrequestreview-7' });
      },
    },
  ]);
  const input = reviewInput();
  input.reviewResult.summary = '## Review limitations\n\n- Did not run the browser suite\n- Native build not exercised';
  const result = await postReview(input, { agent: 'naru' }, { spawn });
  assert.equal(result.ok, true, result.error);
  assert.match(posted.body, /## Review limitations/);
  assert.match(posted.body, /Did not run the browser suite/);
  assert.match(posted.body, /Native build not exercised/);
});

test('bounded summary changes alter the dedupe digest', async () => {
  const head = 'b'.repeat(40);
  let posted = {} as PostedReview;
  const first = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head) }),
    { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
      posted = parsePostedReview(options);
      return response({ id: 302 });
    } },
  ]);
  const initial = reviewInput({ head });
  initial.reviewResult.summary = 'Browser suite not run';
  assert.equal((await postReview(initial, { agent: 'naru' }, { spawn: first.spawn })).ok, true);

  const marker = reviewMarker(posted.body);
  const reviews = [{ id: 302, commit_id: head, body: marker, user: { login: 'viewer' } }];
  const changed = reviewInput({ head, reviews });
  changed.reviewResult.summary = 'Native build not run';
  const second = fakeSpawn(snapshotHandlers({ meta: pullMeta(head), reviews }));
  const result = await postReview(changed, { agent: 'naru' }, { spawn: second.spawn });
  assert.equal(result.ok, false);
  assert.match(result.error, /different Naru review/);
  assert.equal(result.postAttempted, false);
  assert.equal(result.correctable, false);
});

test('v3 derived event and evidence limitations alter same-head dedupe', async () => {
  const eventHead = '71'.repeat(20);
  let eventPost = {} as PostedReview;
  const firstEvent = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(eventHead) }),
    { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
      eventPost = parsePostedReview(options);
      return response({ id: 701 });
    } },
  ]);
  const approve = reviewInputV3({ head: eventHead, submissionPolicy: 'approve-if-clear', conclusion: 'clear' });
  assert.equal((await postReview(approve, { agent: 'naru' }, { spawn: firstEvent.spawn })).data.event, 'APPROVE');
  const eventMarker = reviewMarker(eventPost.body);
  const eventReviews = [{ id: 701, commit_id: eventHead, body: eventMarker, user: { login: 'viewer' } }];
  const secondEvent = fakeSpawn(snapshotHandlers({ meta: pullMeta(eventHead), reviews: eventReviews }));
  const comment = reviewInputV3({ head: eventHead, reviews: eventReviews, submissionPolicy: 'comment-only', conclusion: 'clear' });
  const eventConflict = await postReview(comment, { agent: 'naru' }, { spawn: secondEvent.spawn });
  assert.match(eventConflict.error, /different Naru review/);

  const limitationHead = '72'.repeat(20);
  let limitationPost = {} as PostedReview;
  const firstLimitation = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(limitationHead) }),
    { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
      limitationPost = parsePostedReview(options);
      return response({ id: 702 });
    } },
  ]);
  const limited = reviewInputV3({ head: limitationHead, posture: 'limited', limitations: ['Browser suite not run'] });
  assert.equal((await postReview(limited, { agent: 'naru' }, { spawn: firstLimitation.spawn })).ok, true);
  const limitationMarker = reviewMarker(limitationPost.body);
  const limitationReviews = [{ id: 702, commit_id: limitationHead, body: limitationMarker, user: { login: 'viewer' } }];
  const changed = reviewInputV3({
    head: limitationHead, reviews: limitationReviews, posture: 'limited', limitations: ['Native build not run'],
  });
  const secondLimitation = fakeSpawn(snapshotHandlers({ meta: pullMeta(limitationHead), reviews: limitationReviews }));
  const limitationConflict = await postReview(changed, { agent: 'naru' }, { spawn: secondLimitation.spawn });
  assert.match(limitationConflict.error, /different Naru review/);

  const postureHead = '73'.repeat(20);
  let posturePost = {} as PostedReview;
  const firstPosture = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(postureHead) }),
    { match: (argv) => argv.includes('POST'), reply: (_argv, options) => {
      posturePost = parsePostedReview(options);
      return response({ id: 703 });
    } },
  ]);
  assert.equal((await postReview(reviewInputV3({ head: postureHead }), { agent: 'naru' }, { spawn: firstPosture.spawn })).data.evidencePosture, 'complete');
  const postureMarker = reviewMarker(posturePost.body);
  const postureReviews = [{ id: 703, commit_id: postureHead, body: postureMarker, user: { login: 'viewer' } }];
  const secondPosture = fakeSpawn(snapshotHandlers({ meta: pullMeta(postureHead), reviews: postureReviews }));
  const postureConflict = await postReview(
    reviewInputV3({ head: postureHead, reviews: postureReviews, posture: 'limited', limitations: ['Manual coverage was limited'] }),
    { agent: 'naru' }, { spawn: secondPosture.spawn },
  );
  assert.match(postureConflict.error, /different Naru review/);
});

test('oversized summary is a correctable pre-POST failure with no I/O', async () => {
  let ioCalls = 0;
  const input = reviewInput({ body: 'x'.repeat(8193) });
  const result = await postReview(input, { agent: 'naru' }, {
    spawn: async () => { ioCalls += 1; throw new Error('unexpected I/O'); },
  });
  assert.match(result.error, /invalid value for summary/);
  assert.equal(result.postAttempted, false);
  assert.equal(result.correctable, true);
  assert.equal(result.outcomeUnknown, false);
  assert.equal(ioCalls, 0);
});

test('rendered non-inline findings participate in final review body bounds', async () => {
  const head = '87'.repeat(20);
  const { spawn, calls } = fakeSpawn(snapshotHandlers({ meta: pullMeta(head) }));
  const input = reviewInputV3({
    head,
    body: 'Bounded summary',
    findings: [
      { body: 'x'.repeat(30 * 1024), priority: 'P2', severity: 'Medium', confidence: 'High' },
      { body: 'y'.repeat(30 * 1024), priority: 'P2', severity: 'Medium', confidence: 'High' },
    ],
  });
  const result = await postReview(input, { agent: 'naru' }, { spawn });
  assert.match(result.error, /rendered non-inline findings exceed/);
  assert.equal(result.correctable, true);
  assert.equal(calls.some((call) => call.argv.includes('POST')), false);
});

test('initial submissionMode still refuses derived limited coverage', async () => {
  const input = reviewInput({ status: 'incomplete', degraded: true });
  input.reviewResult.submissionMode = 'complete';
  const fake = fakeSpawn(snapshotHandlers());
  const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
  assert.match(result.error, /submissionMode=limited/);
  assert.equal(fake.calls.some(call => call.argv.includes('POST')), false);
});

test('v5 609-file/37-missing incident manifest stays metadata-only with patch evidence unknown', async () => {
  const head = '91'.repeat(20);
  const files = Array.from({ length: 609 }, (_, index) => index < 37
    ? { ...changedFile(`src/missing-${index}.js`), patch: undefined }
    : changedFile(`src/file-${index}.js`));
  const fake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }));
  const result = JSON.parse(await githubReadTool.execute({
    input: { operation: 'pull-manifest', owner: 'owner', repo: 'repo', number: 42 },
  }, { spawn: fake.spawn }));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.files.length, 609);
  assert.deepEqual(result.data.evidenceSummary, {
    total: 609, acquired: 0, complete: 0, limited: 0, unknown: 609,
  });
  assert.equal(result.data.recovery.status, 'not-attempted');
  assert.match(result.data.evidenceDigest, /^[0-9a-f]{64}$/);
  assert.equal(Object.hasOwn(result.data.files[0], 'patch'), false);
});

test('v5 posting reacquires multiple finite batches and never uses the monolithic pull snapshot', async () => {
  const head = '90'.repeat(20);
  const files = Array.from({ length: 101 }, (_, index) => changedFile(`src/file-${index}.js`));
  const fake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }),
    { match: argv => argv.includes('POST'), reply: response({ id: 900 }) },
  ]);
  const input = reviewInput({ head, files, comments: [] });
  const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.ok, true, result.error);
  const fileReads = fake.calls.filter(call => call.argv[3] === 'GET' && has(call.argv, 'pulls/42/files'));
  assert.ok(fileReads.length > 4);
  assert.equal(fileReads.every(call => call.argv.includes('--jq')), true);
  const evidenceReads = fileReads.filter(call => call.argv[call.argv.indexOf('--jq') + 1]?.includes('patch_base64'));
  assert.equal(evidenceReads.length, 14);
  assert.equal(fileReads.length, 22);
  assert.equal(fake.calls.filter(call => call.argv.includes('POST')).length, 1);
});

test('v5 posting acquires a 3000-file, 30-batch review with linear file-list traffic', async () => {
  const head = '89'.repeat(20);
  const files = Array.from({ length: 3000 }, (_, index) => changedFile(`src/scale-${index}.js`));
  const fake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }),
    { match: argv => argv.includes('POST'), reply: response({ id: 899 }) },
  ]);
  const result = await postReview(reviewInput({ head, files, comments: [] }), { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.ok, true, result.error);
  const fileReads = fake.calls.filter(call => call.argv[3] === 'GET' && has(call.argv, 'pulls/42/files'));
  const compactReads = fileReads.filter(call => call.argv[call.argv.indexOf('--jq') + 1]?.includes('map({filename'));
  const evidenceReads = fileReads.filter(call => call.argv[call.argv.indexOf('--jq') + 1]?.includes('patch_base64'));
  assert.equal(compactReads.length, 120);
  assert.equal(evidenceReads.length, 376);
  assert.equal(fileReads.length, 496);
  assert.ok(fileReads.length < 500);
  assert.equal(fake.calls.filter(call => call.argv.includes('POST')).length, 1);
});

test('streamed 3000-file near-limit evidence retains no raw patches across 16-file pages', async () => {
  const head = '8f'.repeat(20);
  const patch = `@@ -1 +1 @@\n ${'x'.repeat(1024 * 1024 - 128)}`;
  const files = Array.from({ length: 3000 }, (_, index) => ({
    ...changedFile(`src/resident-${index}.js`, patch), additions: 0, deletions: 0, changes: 0,
  }));
  const target = { owner: 'owner', repo: 'repo', number: 42 };
  const manifest = await pullManifest(target, {
    spawn: fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files })).spawn,
  });
  const declarations = Array.from({ length: 30 }, (_, index) => ({
    paths: files.slice(index * 100, index * 100 + 100).map(file => file.filename),
  }));
  const pageMetrics: EvidencePageMetrics[] = [];
  const fake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }));
  const acquired = await pullFileBatchesAtManifest(manifest, declarations, {
    spawn: fake.spawn,
    onEvidencePage: metric => { pageMetrics.push(metric); },
  });
  assert.equal(pageMetrics.length, 188);
  assert.equal(Math.max(...pageMetrics.map(metric => metric.files)), 16);
  assert.ok(Math.max(...pageMetrics.map(metric => metric.inFlightPatchBytes)) < 16 * 1024 * 1024);
  assert.ok(Math.max(...pageMetrics.map(metric => metric.inFlightBase64Bytes)) < 32 * 1024 * 1024);
  assert.equal(pageMetrics.every(metric => metric.retainedPatchBytes === 0), true);
  assert.equal(acquired.batches.length, 30);
  for (let index = 0; index < acquired.batches.length; index += 1) {
    const batch = requiredAt(acquired.batches, index);
    const declaration = requiredAt(declarations, index);
    const rawBatch = files.slice(index * 100, index * 100 + 100);
    assert.deepEqual(batch.files.map(file => file.filename), declaration.paths);
    assert.equal(batch.files.every(file => file.patch === undefined), true);
    assert.equal(batch.files.filter(file => file.patchEvidence.reason === 'complete').length, 16);
    assert.equal(batch.files.filter(file => file.patchEvidence.reason === 'aggregate-byte-limit').length, 84);
    assert.equal(batch.batchDigest, digestRawFileBatch(manifest, declaration.paths, rawBatch));
  }
  const evidenceCalls = fake.calls.filter(call => call.argv.includes('--jq')
    && argumentAfter(call.argv, '--jq').includes('patch_base64'));
  assert.equal(evidenceCalls.length, 188);
});

test('midstream evidence failure stops later pages and prevents POST', async () => {
  const head = '81'.repeat(20);
  const files = Array.from({ length: 33 }, (_, index) => changedFile(`src/midstream-${index}.js`));
  const truncated = { ...response('[{"filename":"partial"}'), stdoutTruncated: true };
  const fake = fakeSpawn([
    { match: argv => argv.includes('--jq')
      && argumentAfter(argv, '--jq').includes('patch_base64')
      && has(argv, 'per_page=16&page=2'), reply: truncated },
    ...snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }),
    { match: argv => argv.includes('POST'), reply: response({ id: 810 }) },
  ]);
  const result = await postReview(reviewInput({ head, files, comments: [] }),
    { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.ok, false);
  assert.match(result.error, /truncated/);
  assert.equal(fake.calls.some(call => has(call.argv, 'per_page=16&page=3')), false);
  assert.equal(fake.calls.some(call => call.argv.includes('POST')), false);
});

test('v5 3000-file partition reconciliation uses set membership without repeated array scans', async () => {
  const source = await readFile(new URL('../tools/naru-lib/review.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('async function boundedV5Evidence');
  const end = source.indexOf('const identity = manifestIdentity(first)', start);
  assert.ok(start >= 0 && end > start);
  const reconciliation = source.slice(start, end);
  assert.match(reconciliation, /const manifestPaths = new Set/);
  assert.match(reconciliation, /const declaredPathSet = new Set/);
  assert.match(reconciliation, /manifestPaths\.has\(path\)/);
  assert.match(reconciliation, /declaredPathSet\.has\(path\)/);
  assert.doesNotMatch(reconciliation, /\.includes\(/);
});

test('v5 posting reconstructs scattered declared batches from one ordered evidence acquisition', async () => {
  const head = '8a'.repeat(20);
  const files = Array.from({ length: 33 }, (_, index) => changedFile(`src/scattered-${index}.js`));
  const input = reviewInput({ head, files, comments: [] });
  const identity = {
    owner: 'owner', repo: 'repo', number: 42,
    baseSha: input.reviewResult.snapshot.baseSha, diffBaseSha: input.reviewResult.snapshot.diffBaseSha, headOwner: HEAD_OWNER, headRepo: HEAD_REPO, headSha: head,
    snapshotId: input.reviewResult.snapshot.id,
    feedbackDigest: input.reviewResult.snapshot.feedbackDigest,
    evidenceDigest: input.reviewResult.snapshot.evidenceDigest,
  };
  const groups = [files.filter((_, index) => index % 2 === 1), files.filter((_, index) => index % 2 === 0)];
  input.reviewResult.coverage.fileBatches = groups.map(group => {
    const paths = group.map(file => file.filename);
    return { paths, batchDigest: digestRawFileBatch(identity, paths, group) };
  });
  input.reviewResult.coverage.recoveryBatches = groups.map(group => {
    const paths = group.map(file => file.filename);
    return { paths, recoveryBatchDigest: digestRecoveryBatch(identity, paths, group.map(evidenceFile)) };
  });
  const fake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }),
    { match: argv => argv.includes('POST'), reply: response({ id: 898 }) },
  ]);
  const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.ok, true, result.error);
  const evidenceReads = fake.calls.filter(call => call.argv.includes('--jq')
    && argumentAfter(call.argv, '--jq').includes('patch_base64'));
  assert.equal(evidenceReads.length, 6);
});

test('internal v5 evidence reapplies the 16 MiB aggregate limit per declared batch', async () => {
  const head = '8b'.repeat(20);
  const files = Array.from({ length: 17 }, (_, index) => ({
    ...changedFile(`src/aggregate-${index}.js`, `@@ -1 +1 @@\n ${'x'.repeat(1024 * 1024 - 128)}`),
    additions: 0, deletions: 0, changes: 0,
  }));
  const input = reviewInput({ head, files, comments: [] });
  input.reviewResult.coverage.ledger[16] = {
    path: requiredAt(files, 16).filename, status: 'blocked', evidence: 'none', note: 'aggregate patch evidence limit',
  };
  input.reviewResult.submissionMode = 'limited';
  const fake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }),
    { match: argv => argv.includes('POST'), reply: response({ id: 897 }) },
  ]);
  const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.evidencePosture, 'limited');
  assert.match(result.data.limitations.join('\n'), /aggregate patch evidence limit/);
});

test('line-map parsing accepts the exact 1024-entry boundary and stops at boundary plus one', async () => {
  const head = 'a4'.repeat(20);
  const over = {
    ...changedFile('src/over-lines.js', `@@ -1,512 +1,513 @@\n${' x\n'.repeat(512)}+extra`),
    additions: 1, deletions: 0, changes: 1,
  };
  const files = [denseContextFile('src/exact-lines.js', 512), over];
  const target = { owner: 'owner', repo: 'repo', number: 42 };
  const manifest = await pullManifest(target, {
    spawn: fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files })).spawn,
  });
  const paths = files.map(file => file.filename);
  const metrics: EvidencePageMetrics[] = [];
  const batch = await pullFilesAtHead({ ...target, baseSha: manifest.baseSha, diffBaseSha: manifest.diffBaseSha, headOwner: manifest.headOwner, headRepo: manifest.headRepo, headSha: manifest.headSha,
    snapshotId: manifest.snapshotId, feedbackDigest: manifest.feedbackDigest,
    evidenceDigest: manifest.evidenceDigest, paths }, {
    spawn: fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files })).spawn,
    onEvidencePage: metric => { metrics.push(metric); },
  });
  const exactFile = requiredAt(batch.files, 0);
  const overFile = requiredAt(batch.files, 1);
  assert.equal(exactFile.patchEvidence.reason, 'complete');
  assert.equal(exactFile.lineMap.left.length + exactFile.lineMap.right.length, 1024);
  assert.equal(overFile.patchEvidence.reason, 'complete');
  assert.equal(overFile.patchEvidence.status, 'complete');
  assert.deepEqual(overFile.lineMap, { left: [], right: [], hunks: [] });
  assert.equal(typeof overFile.patch, 'string');
  assert.equal(metrics.length, 1);
  assert.equal(requiredAt(metrics, 0).visitedPatchLines, 513 + 514);
  assert.equal(requiredAt(metrics, 0).retainedLineMapEntries, 1024);
  assert.equal(requiredAt(metrics, 0).retainedLineMapHunkObjects, 0);
  assert.equal(batch.batchDigest, digestRawFileBatch(manifest, paths, files));

  const source = await readFile(new URL('../tools/naru-lib/github.mjs', import.meta.url), 'utf8');
  const parser = source.slice(source.indexOf('function assessPatch'), source.indexOf('function summarizeFile'));
  assert.doesNotMatch(parser, /patch\.split\(/);
});

test('v5 binds compare merge-base separately from base-ref freshness identity', async () => {
  const head = 'a8'.repeat(20);
  const diffBase = 'd8'.repeat(20);
  const files = [changedFile()];
  const compare: SpawnHandler = {
    match: argv => argv[3] === 'GET' && has(argv, '/compare/'),
    reply: response({
      url: `https://api.github.com/repos/owner/repo/compare/${BASE}...${head}`,
      permalink_url: `https://github.com/owner/repo/compare/${BASE}...${head}`,
      merge_base_commit: { sha: diffBase },
      base_commit: { sha: BASE },
      commits: [{ sha: head }],
    }),
  };
  const manifest = await pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, {
    spawn: fakeSpawn([compare, ...snapshotHandlers({ meta: pullMeta(head), files })]).spawn,
  });
  assert.equal(manifest.baseSha, BASE);
  assert.equal(manifest.diffBaseSha, diffBase);
  assert.notEqual(manifest.snapshotId, snapshotId('owner', 'repo', 42, head, BASE, files, BASE));
  assert.notEqual(manifest.evidenceDigest, digestEvidence(head, BASE, files, BASE));
});

test('v5 accepts fork-qualified immutable compare binding without head_commit', async () => {
  const head = 'a6'.repeat(20);
  const meta = pullMeta(head, BASE, 1, 42, { headOwner: 'ForkOwner', headRepo: 'fork-repo' });
  const compare: SpawnHandler = {
    match: argv => argv[3] === 'GET' && has(argv, '/compare/'),
    reply: response({
      permalink_url: `https://github.com/OWNER/repo/compare/${BASE}...forkowner:${head}`,
      merge_base_commit: { sha: BASE },
      base_commit: { sha: BASE },
      commits: [{ sha: head }],
    }),
  };
  const manifest = await pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, {
    spawn: fakeSpawn([compare, ...snapshotHandlers({ meta })]).spawn,
  });
  assert.equal(manifest.headOwner, 'ForkOwner');
  assert.equal(manifest.headSha, head);
});

test('compare binding uses canonical PR repository identity after an alias redirect', async () => {
  const head = 'a5'.repeat(20);
  const meta = pullMeta(head);
  meta.base.repo = { name: 'canonical-repo', owner: { login: 'CanonicalOwner' } };
  const compare: SpawnHandler = {
    match: argv => argv[3] === 'GET' && has(argv, '/compare/'),
    reply: response({
      url: `https://api.github.com/repos/CanonicalOwner/canonical-repo/compare/${BASE}...${head}`,
      merge_base_commit: { sha: BASE },
      base_commit: { sha: BASE },
      commits: [{ sha: head }],
    }),
  };
  const target = { owner: 'old-owner', repo: 'old-repo', number: 42 };
  for (const acquire of [pullManifest, pullSnapshot]) {
    const fake = fakeSpawn([compare, ...snapshotHandlers({ meta })]);
    const result = await acquire(target, { spawn: fake.spawn });
    assert.equal(result.owner, 'CanonicalOwner');
    assert.equal(result.repo, 'canonical-repo');
    assert.equal(fake.calls.some(call => has(call.argv, `repos/CanonicalOwner/canonical-repo/compare/${BASE}...${head}`)), true);
  }
});

test('v5 rejects missing, malformed, and mismatched immutable compare bindings', async () => {
  const head = 'a7'.repeat(20);
  const invalidResponses = [
    { merge_base_commit: { sha: BASE }, base_commit: { sha: BASE }, commits: [{ sha: head }] },
    { url: 'not-a-url', merge_base_commit: { sha: BASE }, base_commit: { sha: BASE } },
    { url: `https://api.github.com/repos/owner/repo/compare/${BASE}...${'0'.repeat(40)}`, merge_base_commit: { sha: BASE }, base_commit: { sha: BASE } },
    { permalink_url: `https://github.com/owner/repo/compare/${'0'.repeat(40)}...${head}`, merge_base_commit: { sha: BASE }, base_commit: { sha: BASE } },
    { url: `https://api.github.com/repos/owner/repo/compare/${BASE}...${head}`, merge_base_commit: { sha: BASE }, base_commit: { sha: '0'.repeat(40) } },
    { url: `https://api.github.com/repos/owner/repo/compare/${BASE}...${head}`, merge_base_commit: { sha: 'invalid' }, base_commit: { sha: BASE } },
  ];
  for (const compareResponse of invalidResponses) {
    const handlers = [
      {
        match: (argv: string[]) => argv[3] === 'GET' && has(argv, '/compare/'),
        reply: response(compareResponse),
      },
      ...snapshotHandlers({ meta: pullMeta(head) }),
    ];
    await assert.rejects(
      pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: fakeSpawn(handlers).spawn }),
      /not bound to the requested base\/head SHAs/,
    );
  }
});

test('v5 fails closed when pull metadata omits the head repository identity', async () => {
  const meta = pullMeta();
  meta.head.repo = undefined as never;
  await assert.rejects(
    pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: fakeSpawn(snapshotHandlers({ meta })).spawn }),
    /missing valid head repository identity/,
  );
});

test('missing-patch recovery is exact-SHA and status-aware for modify, add, delete, and rename', async () => {
  const head = 'a9'.repeat(20);
  const files = [
    { ...changedFile('src/modified.js'), patch: undefined },
    { ...changedFile('src/added.js'), patch: undefined, status: 'added', additions: 1, deletions: 0, changes: 1 },
    { ...changedFile('src/deleted.js'), patch: undefined, status: 'removed', additions: 0, deletions: 1, changes: 1 },
    { ...changedFile('src/renamed.js'), patch: undefined, status: 'renamed', previous_filename: 'src/old.js' },
  ];
  const handlers = snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files });
  const manifest = await pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: fakeSpawn(handlers).spawn });
  const paths = files.map(file => file.filename);
  const fake = fakeSpawn(handlers);
  const batch = await pullFilesAtHead({ ...manifest, paths }, { spawn: fake.spawn });
  assert.equal(batch.files.every(file => file.recoveryEvidence?.status === 'complete'), true);
  assert.deepEqual(requiredAt(batch.files, 1).recoveryEvidence?.base, { path: null, bytes: 0, digest: null, absent: true });
  assert.deepEqual(requiredAt(batch.files, 2).recoveryEvidence?.head, { path: null, bytes: 0, digest: null, absent: true });
  assert.equal(requiredAt(batch.files, 3).recoveryEvidence?.base.path, 'src/old.js');
  assert.equal(fake.calls.filter(call => has(call.argv, '/contents/')).length, 8);
  assert.equal(fake.calls.filter(call => has(call.argv, '/commits/')).length, 2);
});

test('missing-patch recovery binds base and fork-head sides to their exact repositories', async () => {
  const head = 'af'.repeat(20);
  const files = [
    { ...changedFile('src/modified.js'), patch: undefined },
    { ...changedFile('src/added.js'), patch: undefined, status: 'added', additions: 1, deletions: 0, changes: 1 },
    { ...changedFile('src/deleted.js'), patch: undefined, status: 'removed', additions: 0, deletions: 1, changes: 1 },
    { ...changedFile('src/renamed.js'), patch: undefined, status: 'renamed', previous_filename: 'src/old.js' },
  ];
  const meta = pullMeta(head, BASE, files.length, 42, { headOwner: 'fork-owner', headRepo: 'fork-repo' });
  const handlers = snapshotHandlers({ meta, files });
  const manifest = await pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: fakeSpawn(handlers).spawn });
  assert.equal(manifest.headOwner, 'fork-owner');
  assert.equal(manifest.headRepo, 'fork-repo');
  const sameRepoManifest = await pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, {
    spawn: fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files })).spawn,
  });
  assert.notEqual(manifest.snapshotId, sameRepoManifest.snapshotId);
  assert.notEqual(manifest.feedbackDigest, sameRepoManifest.feedbackDigest);
  assert.notEqual(manifest.evidenceDigest, sameRepoManifest.evidenceDigest);
  const fake = fakeSpawn(handlers);
  const batch = await pullFilesAtHead({ ...manifest, paths: files.map(file => file.filename) }, { spawn: fake.spawn });
  assert.equal(batch.files.every(file => file.recoveryEvidence?.status === 'complete'), true);
  const exactReads = fake.calls.filter(call => has(call.argv, '/commits/') || has(call.argv, '/contents/'))
    .map(call => call.argv.at(-1) ?? '');
  assert.equal(exactReads.some(endpoint => endpoint.includes(`repos/owner/repo/commits/${BASE}`)), true);
  assert.equal(exactReads.some(endpoint => endpoint.includes(`repos/fork-owner/fork-repo/commits/${head}`)), true);
  assert.equal(exactReads.filter(endpoint => endpoint.includes('repos/owner/repo/contents/')).length, 4);
  assert.equal(exactReads.filter(endpoint => endpoint.includes('repos/fork-owner/fork-repo/contents/')).length, 4);
});

test('v5 fork identity is required by posting freshness and bound into its marker', async () => {
  const head = 'ad'.repeat(20);
  const headOwner = 'fork-owner';
  const headRepo = 'fork-repo';
  const input = reviewInput({ head, headOwner, headRepo, comments: [] });
  let posted = {} as PostedReview;
  const fake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head, BASE, 1, 42, { headOwner, headRepo }) }),
    { match: argv => argv.includes('POST'), reply: (_argv, options) => { posted = parsePostedReview(options); return response({ id: 1199 }); } },
  ]);
  const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.ok, true, result.error);
  assert.match(posted.body, /headRepo=fork-owner\/fork-repo/);

  const stale = structuredClone(input);
  stale.reviewResult.snapshot.headRepo = 'other-fork';
  const rejected = await postReview(stale, { agent: 'naru' }, {
    spawn: fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, 1, 42, { headOwner, headRepo }) })).spawn,
  });
  assert.match(rejected.error, /headRepo mismatch|snapshot ID mismatch/);
});

test('missing-patch recovery rejects an unresolvable exact commit before interpreting absent files', async () => {
  const head = 'ae'.repeat(20);
  const files = [{ ...changedFile('src/added.js'), patch: undefined, status: 'added', additions: 1, deletions: 0, changes: 1 }];
  const handlers = snapshotHandlers({ meta: pullMeta(head), files });
  const manifest = await pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: fakeSpawn(handlers).spawn });
  const fake = fakeSpawn([
    { match: argv => argv[3] === 'GET' && has(argv, `/commits/${BASE}`), reply: response({ message: 'Not Found', status: '404' }, false) },
    ...handlers,
  ]);
  await assert.rejects(
    pullFilesAtHead({ ...manifest, paths: ['src/added.js'] }, { spawn: fake.spawn }),
  );
  assert.equal(fake.calls.some(call => has(call.argv, '/contents/')), false);
});

test('missing-patch recovery fails closed on invalid encoding, oversize, unexpected absence, and binary text', async () => {
  const cases: Array<[string, ProcessResult, RegExp]> = [
    ['invalid', response({ encoding: 'base64', size: 1, content: '***' }), /binary-or-invalid-utf8/],
    ['oversize', response({ encoding: 'base64', size: 1024 * 1024 + 1, content: '' }), /per-side-byte-limit/],
    ['absent', response({ message: 'Not Found', status: '404' }, false), /unexpected-absence/],
    ['binary', response({ encoding: 'base64', size: 1, content: '/w==' }), /binary-or-invalid-utf8/],
  ];
  for (const [seed, contentReply, reason] of cases) {
    const head = hashString(seed).slice(0, 40);
    const files = [{ ...changedFile(`src/${seed}.js`), patch: undefined }];
    const handlers = snapshotHandlers({ meta: pullMeta(head), files });
    const manifest = await pullManifest({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: fakeSpawn(handlers).spawn });
    const fake = fakeSpawn([
      { match: argv => argv[3] === 'GET' && has(argv, '/contents/'), reply: contentReply },
      ...handlers,
    ]);
    const batch = await pullFilesAtHead({ ...manifest, paths: [requiredAt(files, 0).filename] }, { spawn: fake.spawn });
    assert.equal(requiredAt(batch.files, 0).recoveryEvidence?.status, 'unavailable', seed);
    assert.match(requiredAt(batch.files, 0).recoveryEvidence?.reason ?? '', reason, seed);
  }
});

test('v5 posting reacquires recovered content in both freshness passes and rejects recovery digest tampering', async () => {
  const head = 'aa'.repeat(20);
  const files = [{ ...changedFile('src/recovered.js'), patch: undefined }];
  const input = reviewInput({ head, files, comments: [] });
  const fake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head), files }),
    { match: argv => argv.includes('POST'), reply: response({ id: 1100 }) },
  ]);
  const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.evidencePosture, 'complete');
  assert.equal(fake.calls.filter(call => has(call.argv, '/contents/')).length, 4);

  const tampered = structuredClone(input);
  requiredAt(tampered.reviewResult.coverage.recoveryBatches, 0).recoveryBatchDigest = 'f'.repeat(64);
  const rejected = fakeSpawn(snapshotHandlers({ meta: pullMeta(head), files }));
  const rejectedResult = await postReview(tampered, { agent: 'naru' }, { spawn: rejected.spawn });
  assert.match(rejectedResult.error, /recovery batch digest mismatch/);
  assert.equal(rejected.calls.some(call => call.argv.includes('POST')), false);
});

test('recovered text supports path-level decisions but never unvalidated inline locations', async () => {
  const head = 'ab'.repeat(20);
  const files = [{ ...changedFile('src/recovered.js'), patch: undefined }];
  let posted = {} as PostedReview;
  const input = reviewInputV3({
    head, files, posture: 'complete', submissionPolicy: 'request-changes-if-blocked', conclusion: 'blocking',
    findings: [
      { path: 'src/recovered.js', body: 'Path-level blocker', priority: 'P1', severity: 'High', confidence: 'High' },
      { path: 'src/recovered.js', line: 1, side: 'RIGHT', body: 'No validated map', priority: 'P2', severity: 'Medium', confidence: 'High' },
    ],
  });
  const fake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head), files }),
    { match: argv => argv.includes('POST'), reply: (_argv, options) => { posted = parsePostedReview(options); return response({ id: 1101 }); } },
  ]);
  const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.ok, true, result.error);
  assert.equal(posted.event, 'REQUEST_CHANGES');
  assert.equal(posted.comments.length, 0);
  assert.match(posted.body, /line and side are not present in the current patch/);
});

test('the 16384-entry batch ceiling follows requested order with public/internal digest parity', async () => {
  const head = 'a5'.repeat(20);
  const files = Array.from({ length: 17 }, (_, index) => denseContextFile(`src/batch-lines-${index}.js`, 512));
  const paths = files.map(file => file.filename).reverse();
  const target = { owner: 'owner', repo: 'repo', number: 42 };
  const manifest = await pullManifest(target, {
    spawn: fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files })).spawn,
  });
  const publicMetrics: EvidencePageMetrics[] = [];
  const publicBatch = await pullFilesAtHead({ ...target, baseSha: manifest.baseSha, diffBaseSha: manifest.diffBaseSha, headOwner: manifest.headOwner, headRepo: manifest.headRepo, headSha: manifest.headSha,
    snapshotId: manifest.snapshotId, feedbackDigest: manifest.feedbackDigest,
    evidenceDigest: manifest.evidenceDigest, paths }, {
    spawn: fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files })).spawn,
    onEvidencePage: metric => { publicMetrics.push(metric); },
  });
  const internalMetrics: EvidencePageMetrics[] = [];
  const internal = await pullFileBatchesAtManifest(manifest, [{ paths }], {
    spawn: fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files })).spawn,
    onEvidencePage: metric => { internalMetrics.push(metric); },
  });
  const internalBatch = requiredAt(internal.batches, 0);
  assert.equal(publicBatch.batchDigest, internalBatch.batchDigest);
  assert.deepEqual(
    publicBatch.files.map(({ patch: _patch, ...file }) => file),
    internalBatch.files.map(({ patch: _patch, ...file }) => file),
  );
  assert.equal(publicBatch.files.slice(0, 16).every(file => file.patchEvidence.reason === 'complete'), true);
  assert.equal(publicBatch.files.slice(0, 16).reduce((total, file) => total
    + file.lineMap.left.length + file.lineMap.right.length, 0), 16_384);
  const overflowFile = requiredAt(publicBatch.files, 16);
  assert.equal(overflowFile.filename, requiredAt(paths, 16));
  assert.equal(overflowFile.patchEvidence.reason, 'complete');
  assert.deepEqual(overflowFile.lineMap, { left: [], right: [], hunks: [] });
  assert.equal(typeof overflowFile.patch, 'string');
  assert.equal(publicMetrics.every(metric => metric.retainedLineMapHunkObjects === 0), true);
  assert.equal(internalMetrics.every(metric => metric.retainedLineMapHunkObjects === 0), true);
  assert.equal(publicMetrics.at(-1)?.retainedLineMapEntries, 17 * 1024);
  assert.equal(internalMetrics.at(-1)?.retainedLineMapEntries, 17 * 1024);
});

test('3000 dense files retain only capped flat numeric line entries and zero hunk objects', async () => {
  const head = 'a6'.repeat(20);
  const patchFile = denseContextFile('unused', 512);
  const files = Array.from({ length: 3000 }, (_, index) => ({
    ...patchFile,
    filename: `src/dense-scale-${index}.js`,
  }));
  const target = { owner: 'owner', repo: 'repo', number: 42 };
  const manifest = await pullManifest(target, {
    spawn: fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files })).spawn,
  });
  const declarations = Array.from({ length: 30 }, (_, index) => ({
    paths: files.slice(index * 100, index * 100 + 100).map(file => file.filename),
  }));
  const metrics: EvidencePageMetrics[] = [];
  const acquired = await pullFileBatchesAtManifest(manifest, declarations, {
    spawn: fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files })).spawn,
    onEvidencePage: metric => { metrics.push(metric); },
  });
  assert.equal(metrics.length, 188);
  assert.equal(metrics.every(metric => metric.retainedPatchBytes === 0), true);
  assert.equal(metrics.every(metric => metric.retainedBase64Bytes === 0), true);
  assert.equal(metrics.every(metric => metric.retainedLineMapHunkObjects === 0), true);
  assert.equal(metrics.at(-1)?.retainedLineMapEntries, 3000 * 1024);
  assert.ok(Math.max(...metrics.map(metric => metric.retainedLineMapEntries)) <= 3000 * 1024);
  assert.ok(Math.max(...metrics.map(metric => metric.visitedPatchLines)) <= 16 * 513);
  for (const batch of acquired.batches) {
    assert.equal(batch.files.slice(0, 16).every(file => file.patchEvidence.reason === 'complete'), true);
    assert.equal(batch.files.slice(16).every(file => file.patchEvidence.reason === 'complete'), true);
    assert.equal(batch.files.reduce((total, file) => total
      + file.lineMap.left.length + file.lineMap.right.length, 0), 16_384);
    assert.equal(batch.files.every(file => file.patch === undefined && file.lineMap.hunks.length === 0), true);
  }
  const source = await readFile(new URL('../tools/naru-lib/github.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /SUMMARY_LINE_MAP_HUNKS/);
});

test('complete-mode formal posting accepts valid line-map-limited evidence without inline locations', async () => {
  const head = 'a7'.repeat(20);
  const files = [denseContextFile('src/formal-lines.js', 2048)];
  const input = reviewInput({ head, files, comments: [] });
  const fake = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }),
    { match: argv => argv.includes('POST'), reply: response({ id: 1001 }) },
  ]);
  const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.evidencePosture, 'complete');
  assert.equal(fake.calls.filter(call => call.argv.includes('POST')).length, 1);
});

test('v5 pull-files batches are exact-head, safe, distinct, bounded, and inventory-bound', async () => {
  const head = '92'.repeat(20);
  const files = [changedFile('src/a.js'), changedFile('src/b.js')];
  const identity = fixtureIdentity(head, files);
  const good = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, 2), files }));
  const result = JSON.parse(await githubReadTool.execute({ input: {
    ...identity, operation: 'pull-files', paths: ['src/b.js'],
  } }, { spawn: good.spawn }));
  assert.deepEqual(result.data.files.map((file: { filename: string }) => file.filename), ['src/b.js']);
  const selectedCall = good.calls.find(call => call.argv.includes('--jq') && argumentAfter(call.argv, '--jq').includes('.filename as $filename'));
  assert.ok(selectedCall);
  const selectedJq = selectedCall.argv[selectedCall.argv.indexOf('--jq') + 1] ?? '';
  assert.match(selectedJq, /"src\/b\.js"/);
  assert.doesNotMatch(selectedJq, /"src\/a\.js"/);

  const invalidSelections: Array<[string[], RegExp]> = [
    [['src/a.js', 'src/a.js'], /duplicate/],
    [['src/unknown.js'], /not members/],
    [['../unsafe'], /safe relative/],
  ];
  for (const [paths, expected] of invalidSelections) {
    const fake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, 2), files }));
    const parsed = JSON.parse(await githubReadTool.execute({ input: {
      ...identity, operation: 'pull-files', paths,
    } }, { spawn: fake.spawn }));
    assert.match(parsed.error, expected);
  }
  const drift = fakeSpawn(snapshotHandlers({ meta: pullMeta('93'.repeat(20), BASE, 2), files }));
  assert.match(JSON.parse(await githubReadTool.execute({ input: {
    ...identity, operation: 'pull-files', paths: ['src/a.js'],
  } }, { spawn: drift.spawn })).error, /manifest identity mismatch/);
  const tooMany = Array.from({ length: 101 }, (_, index) => `src/${index}.js`);
  assert.match(JSON.parse(await githubReadTool.execute({ input: {
    ...identity, operation: 'pull-files', paths: tooMany,
  } })).error, /1-100/);
});

test('internal one-pass evidence produces the same declared batch digest as public pull-files', async () => {
  const head = '8c'.repeat(20);
  const files = Array.from({ length: 21 }, (_, index) => changedFile(`src/equivalent-${index}.js`));
  const target = { owner: 'owner', repo: 'repo', number: 42 };
  const manifestFake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }));
  const manifest = await pullManifest(target, { spawn: manifestFake.spawn });
  const paths = ['src/equivalent-20.js', 'src/equivalent-0.js', 'src/equivalent-11.js'];
  const publicFake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }));
  const publicBatch = await pullFilesAtHead({
    ...target, baseSha: manifest.baseSha, diffBaseSha: manifest.diffBaseSha, headOwner: manifest.headOwner, headRepo: manifest.headRepo, headSha: manifest.headSha, snapshotId: manifest.snapshotId,
    feedbackDigest: manifest.feedbackDigest, evidenceDigest: manifest.evidenceDigest, paths,
  }, { spawn: publicFake.spawn });
  const internalFake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }));
  const internal = await pullFileBatchesAtManifest(manifest, [{ paths }], { spawn: internalFake.spawn });
  const internalBatch = requiredAt(internal.batches, 0);
  assert.equal(internalBatch.batchDigest, publicBatch.batchDigest);
  assert.deepEqual(
    internalBatch.files.map(({ patch: _patch, ...file }) => file),
    publicBatch.files.map(({ patch: _patch, ...file }) => file),
  );
});

test('public pull-files bounds 100 near-limit paths into fixed 16-file evidence pages', async () => {
  const head = '8d'.repeat(20);
  const patch = `@@ -1 +1 @@\n ${'x'.repeat(1024 * 1024 - 128)}`;
  const files = Array.from({ length: 100 }, (_, index) => ({
    ...changedFile(`src/bounded-${index}.js`, patch), additions: 0, deletions: 0, changes: 0,
  }));
  const identity = fixtureIdentity(head, files);
  const fake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }));
  const batch = await pullFilesAtHead({ ...identity,
    paths: files.map(file => file.filename) }, { spawn: fake.spawn });
  assert.equal(batch.files.length, 100);
  assert.equal(batch.files.filter(file => file.patchEvidence.reason === 'complete').length, 16);
  assert.equal(batch.files.filter(file => file.patchEvidence.reason === 'aggregate-byte-limit').length, 84);
  const selectedCalls = fake.calls.filter(call => call.argv.includes('--jq')
    && argumentAfter(call.argv, '--jq').includes('.filename as $filename'));
  assert.equal(selectedCalls.length, 7);
  assert.equal(selectedCalls.every(call => has(call.argv, 'per_page=16')), true);
  assert.equal(selectedCalls.every(call => !call.argv.includes('--slurp')), true);
});

test('reversed 17-file near-limit batch has identical public/internal aggregate assignment and digest', async () => {
  const head = '8e'.repeat(20);
  const patch = `@@ -1 +1 @@\n ${'x'.repeat(1024 * 1024 - 128)}`;
  const files = Array.from({ length: 17 }, (_, index) => ({
    ...changedFile(`src/reversed-${index}.js`, patch), additions: 0, deletions: 0, changes: 0,
  }));
  const paths = files.map(file => file.filename).reverse();
  const target = { owner: 'owner', repo: 'repo', number: 42 };
  const manifestFake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }));
  const manifest = await pullManifest(target, { spawn: manifestFake.spawn });
  const publicFake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }));
  const publicBatch = await pullFilesAtHead({ ...target, baseSha: manifest.baseSha, diffBaseSha: manifest.diffBaseSha, headOwner: manifest.headOwner, headRepo: manifest.headRepo, headSha: manifest.headSha,
    snapshotId: manifest.snapshotId, feedbackDigest: manifest.feedbackDigest, evidenceDigest: manifest.evidenceDigest, paths },
  { spawn: publicFake.spawn });
  const internalFake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }));
  const internal = await pullFileBatchesAtManifest(manifest, [{ paths }], { spawn: internalFake.spawn });
  const internalBatch = requiredAt(internal.batches, 0);
  assert.equal(publicBatch.batchDigest, internalBatch.batchDigest);
  assert.deepEqual(
    publicBatch.files.map(({ patch: _patch, ...file }) => file),
    internalBatch.files.map(({ patch: _patch, ...file }) => file),
  );
  assert.deepEqual(publicBatch.files.map(file => file.filename), paths);
  assert.equal(publicBatch.files.at(-1)?.filename, 'src/reversed-0.js');
  assert.equal(publicBatch.files.at(-1)?.patchEvidence.reason, 'aggregate-byte-limit');
  assert.equal(publicBatch.files.slice(0, -1).every(file => file.patchEvidence.reason === 'complete'), true);
});

test('public pull-files rejects selected immutable metadata mismatches', async () => {
  const head = '8f'.repeat(20);
  const files = [changedFile('src/metadata.js')];
  const identity = fixtureIdentity(head, files);
  const patch = requiredAt(files, 0).patch ?? '';
  const mismatch = {
    ...requiredAt(files, 0), sha: 'd'.repeat(40), patch_bytes: Buffer.byteLength(patch), patch_oversized: false,
    patch_base64: Buffer.from(patch).toString('base64'),
  };
  const fake = fakeSpawn([
    { match: argv => argv.includes('--jq') && argumentAfter(argv, '--jq').includes('.filename as $filename'),
      reply: response([mismatch]) },
    ...snapshotHandlers({ meta: pullMeta(head), files }),
  ]);
  await assert.rejects(pullFilesAtHead({ ...identity,
    paths: ['src/metadata.js'] }, { spawn: fake.spawn }), /metadata changed/);
});

test('v5 pull-feedback reads one advertised page with manifest-bound metadata and body digest', async () => {
  const head = '94'.repeat(20);
  const files = [changedFile()];
  const reviews = Array.from({ length: 101 }, (_, index) => ({
    id: index + 1,
    state: 'COMMENTED',
    commit_id: head,
    body: `review ${index + 1}`,
    user: { login: 'reviewer' },
    submitted_at: `2026-01-01T00:${String(index).padStart(2, '0')}:00Z`,
    html_url: `https://github.com/owner/repo/pull/42#pullrequestreview-${index + 1}`,
  }));
  const identity = fixtureIdentity(head, files, { reviews });
  const fake = fakeSpawn([
    {
      match: argv => argv[3] === 'GET' && has(argv, 'pulls/42/reviews?per_page=100&page=2'),
      reply: response([reviews[100]]),
    },
    ...snapshotHandlers({ meta: pullMeta(head), files, reviews }),
  ]);
  const result = JSON.parse(await githubReadTool.execute({ input: {
    ...identity, operation: 'pull-feedback', kind: 'reviews', page: 2,
  } }, { spawn: fake.spawn }));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.pages, 2);
  assert.equal(result.data.items.length, 1);
  assert.equal(result.data.items[0].body, 'review 101');
  assert.match(result.data.pageDigest, /^[0-9a-f]{64}$/);
  const pageCall = fake.calls.find(call => has(call.argv, 'pulls/42/reviews?per_page=100&page=2'));
  assert.ok(pageCall);
  assert.equal(pageCall.argv.includes('--paginate'), false);
  assert.ok(pageCall.argv.includes('--jq'));
});

test('compact manifest excludes huge patches at the gh boundary and shares full-snapshot identity digests', async () => {
  const head = '9d'.repeat(20);
  const huge = `@@ -1,1 +1,1 @@\n-old\n+${'x'.repeat(2 * 1024 * 1024)}`;
  const files = [{ ...changedFile('src/huge.js', huge), additions: 1, deletions: 1, changes: 2 }];
  const manifestFake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head), files }));
  const manifestResult = JSON.parse(await githubReadTool.execute({ input: {
    operation: 'pull-manifest', owner: 'owner', repo: 'repo', number: 42,
  } }, { spawn: manifestFake.spawn }));
  assert.equal(manifestResult.ok, true, manifestResult.error);
  assert.equal(JSON.stringify(manifestResult).includes('x'.repeat(1024)), false);
  const projectedCalls = manifestFake.calls.filter(call => call.argv.includes('--jq'));
  assert.equal(projectedCalls.some(call => call.argv.includes('--slurp') || call.argv.includes('--template')), false);
  const fileProjection = projectedCalls.find(call => has(call.argv, 'pulls/42/files'));
  assert.ok(fileProjection);
  assert.doesNotMatch(argumentAfter(fileProjection.argv, '--jq'), /patch/);
  for (const call of projectedCalls.filter(item => !has(item.argv, 'pulls/42/files'))) {
    assert.doesNotMatch(argumentAfter(call.argv, '--jq'), /body/);
  }

  const fullFake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head), files }));
  const snapshot = await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: fullFake.spawn });
  assert.equal(manifestResult.data.snapshotId, snapshot.snapshotId);
  assert.equal(manifestResult.data.feedbackDigest, snapshot.feedbackDigest);
  assert.equal(manifestResult.data.evidenceDigest, snapshot.evidenceDigest);
});

test('compact pagination preserves manifest order while batches return requested order only', async () => {
  const head = '9e'.repeat(20);
  const files = Array.from({ length: 101 }, (_, index) => changedFile(`src/file-${index}.js`));
  const identity = fixtureIdentity(head, files);
  const handlers = snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files });
  const manifestFake = fakeSpawn(handlers);
  const manifest = JSON.parse(await githubReadTool.execute({ input: {
    operation: 'pull-manifest', owner: 'owner', repo: 'repo', number: 42,
  } }, { spawn: manifestFake.spawn }));
  assert.equal(manifest.ok, true, manifest.error);
  assert.deepEqual(manifest.data.files.map((file: { path: string }) => file.path), files.map(file => file.filename));
  const manifestFileCalls = manifestFake.calls.filter(call => call.argv.includes('--jq') && has(call.argv, 'pulls/42/files'));
  assert.deepEqual(manifestFileCalls.map(call => call.argv.find(arg => arg.includes('pulls/42/files?'))), [
    'repos/owner/repo/pulls/42/files?per_page=100&page=1',
    'repos/owner/repo/pulls/42/files?per_page=100&page=2',
  ]);
  assert.equal(manifestFake.calls.some(call => call.argv.includes('--jq') && call.argv.includes('--slurp')), false);

  const batchFake = fakeSpawn(handlers);
  const batch = JSON.parse(await githubReadTool.execute({ input: {
    ...identity, operation: 'pull-files', paths: ['src/file-100.js', 'src/file-0.js'],
  } }, { spawn: batchFake.spawn }));
  assert.equal(batch.ok, true, batch.error);
  assert.deepEqual(batch.data.files.map((file: { filename: string }) => file.filename), ['src/file-100.js', 'src/file-0.js']);
  const selectedCalls = batchFake.calls.filter(call => call.argv.includes('--jq')
    && argumentAfter(call.argv, '--jq').includes('.filename as $filename'));
  assert.deepEqual(selectedCalls.map(call => call.argv.find(arg => arg.includes('pulls/42/files?'))),
    Array.from({ length: 7 }, (_, index) => `repos/owner/repo/pulls/42/files?per_page=16&page=${index + 1}`));
});

test('multi-page selected projections reject missing and duplicate response membership', async () => {
  const head = 'a2'.repeat(20);
  const files = Array.from({ length: 101 }, (_, index) => changedFile(`src/member-${index}.js`));
  const identity = fixtureIdentity(head, files);
  const selectedProjection = (argv: string[]) => argv.includes('--jq')
    && argumentAfter(argv, '--jq').includes('.filename as $filename');

  const missing = fakeSpawn([
    { match: selectedProjection, reply: response([]) },
    ...snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }),
  ]);
  const missingResult = JSON.parse(await githubReadTool.execute({ input: {
    ...identity, operation: 'pull-files', paths: ['src/member-100.js'],
  } }, { spawn: missing.spawn }));
  assert.match(missingResult.error, /omitted requested paths/);

  const duplicateFile = requiredAt(files, 100);
  const duplicatePatch = duplicateFile.patch ?? '';
  const duplicateProjection = {
    ...duplicateFile, patch_bytes: Buffer.byteLength(duplicatePatch), patch_oversized: false,
    patch_base64: Buffer.from(duplicatePatch).toString('base64'),
  };
  const duplicate = fakeSpawn([
    { match: selectedProjection, reply: response([duplicateProjection]) },
    ...snapshotHandlers({ meta: pullMeta(head, BASE, files.length), files }),
  ]);
  const duplicateResult = JSON.parse(await githubReadTool.execute({ input: {
    ...identity, operation: 'pull-files', paths: ['src/member-100.js'],
  } }, { spawn: duplicate.spawn }));
  assert.match(duplicateResult.error, /duplicated path/);
});

test('selected-file jq embeds validated paths only as a JSON value', async () => {
  const head = '9f'.repeat(20);
  const path = 'src/a") | error("boom.js';
  assert.equal(validate.isSafeRelativePath(path), true);
  const files = [changedFile(path)];
  const identity = fixtureIdentity(head, files);
  const fake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head), files }));
  const result = JSON.parse(await githubReadTool.execute({ input: {
    ...identity, operation: 'pull-files', paths: [path],
  } }, { spawn: fake.spawn }));
  assert.equal(result.ok, true, result.error);
  const selectedCall = fake.calls.find(call => call.argv.includes('--jq') && argumentAfter(call.argv, '--jq').includes('.filename as $filename'));
  assert.ok(selectedCall);
  const jq = selectedCall.argv[selectedCall.argv.indexOf('--jq') + 1] ?? '';
  const encoded = jq.match(/\$filename \| (.+) \| index\(\$filename\)/)?.[1];
  assert.ok(encoded);
  assert.deepEqual(JSON.parse(encoded), [path]);
  assert.equal(selectedCall.argv.includes('--paginate'), false);
  assert.equal(selectedCall.argv.includes('--slurp'), false);
  assert.ok(has(selectedCall.argv, 'pulls/42/files?per_page=16&page=1'));
});

test('projected compact file pagination enforces the 3000-file page ceiling', async () => {
  const head = 'a1'.repeat(20);
  const files = Array.from({ length: 3000 }, (_, index) => changedFile(`src/ceiling-${index}.js`));
  const fake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, 3001), files }));
  const result = JSON.parse(await githubReadTool.execute({ input: {
    operation: 'pull-manifest', owner: 'owner', repo: 'repo', number: 42,
  } }, { spawn: fake.spawn }));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.reviewability.inventoryComplete, false);
  const fileCalls = fake.calls.filter(call => call.argv.includes('--jq') && has(call.argv, 'pulls/42/files?'));
  assert.equal(fileCalls.length, 30);
  assert.ok(has(fileCalls.at(-1)?.argv ?? [], 'pulls/42/files?per_page=100&page=30'));
  assert.equal(fake.calls.some(call => has(call.argv, 'pulls/42/files?per_page=100&page=31')), false);
});

test('compact manifest fails closed when changed_files metadata is missing or invalid', async () => {
  const head = 'a3'.repeat(20);
  const smallFiles = [changedFile('src/a.js'), changedFile('src/b.js')];
  for (const changedFiles of [undefined, -1, 1.5]) {
    const meta = { ...pullMeta(head, BASE, smallFiles.length), changed_files: changedFiles };
    const fake = fakeSpawn(snapshotHandlers({ meta, files: smallFiles }));
    const result = JSON.parse(await githubReadTool.execute({ input: {
      operation: 'pull-manifest', owner: 'owner', repo: 'repo', number: 42,
    } }, { spawn: fake.spawn }));
    assert.equal(result.ok, true, result.error);
    assert.equal(result.data.reviewability.status, 'unpostable');
    assert.equal(result.data.reviewability.inventoryComplete, false);
    assert.match(result.data.warnings.join('\n'), /inventory integrity is unknown/);
  }

  const validSmall = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, smallFiles.length), files: smallFiles }));
  const validSmallResult = JSON.parse(await githubReadTool.execute({ input: {
    operation: 'pull-manifest', owner: 'owner', repo: 'repo', number: 42,
  } }, { spawn: validSmall.spawn }));
  assert.equal(validSmallResult.data.reviewability.inventoryComplete, true);

  const ceilingFiles = Array.from({ length: 3000 }, (_, index) => changedFile(`src/unknown-${index}.js`));
  const missingMeta = { ...pullMeta(head, BASE, 3000), changed_files: undefined };
  const missingCeiling = fakeSpawn(snapshotHandlers({ meta: missingMeta, files: ceilingFiles }));
  const missingCeilingResult = JSON.parse(await githubReadTool.execute({ input: {
    operation: 'pull-manifest', owner: 'owner', repo: 'repo', number: 42,
  } }, { spawn: missingCeiling.spawn }));
  assert.equal(missingCeilingResult.data.fetchedFiles, 3000);
  assert.equal(missingCeilingResult.data.reviewability.status, 'unpostable');
  assert.equal(missingCeilingResult.data.reviewability.inventoryComplete, false);
  assert.equal(missingCeiling.calls.some(call => has(call.argv, 'pulls/42/files?per_page=100&page=31')), false);

  const validCeiling = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, 3000), files: ceilingFiles }));
  const validCeilingResult = JSON.parse(await githubReadTool.execute({ input: {
    operation: 'pull-manifest', owner: 'owner', repo: 'repo', number: 42,
  } }, { spawn: validCeiling.spawn }));
  assert.equal(validCeilingResult.data.fetchedFiles, 3000);
  assert.equal(validCeilingResult.data.reviewability.status, 'manifest');
  assert.equal(validCeilingResult.data.reviewability.inventoryComplete, true);
});

test('compact GitHub acquisition reports stdout truncation before JSON parsing', async () => {
  const truncated = {
    ...response('[{"filename":"src/a.js"'),
    stdoutTruncated: true,
  };
  const fake = fakeSpawn([
    { match: argv => argv[3] === 'GET' && has(argv, 'pulls/42/files') && argv.includes('--jq'), reply: truncated },
    ...snapshotHandlers(),
  ]);
  const result = JSON.parse(await githubReadTool.execute({ input: {
    operation: 'pull-manifest', owner: 'owner', repo: 'repo', number: 42,
  } }, { spawn: fake.spawn }));
  assert.match(result.error, /bounded GitHub response was truncated/);
  assert.doesNotMatch(result.error, /non-JSON/);
});

test('v5 ledger and feedback acknowledgement are exact and caller completeness is forbidden', async () => {
  const head = '94'.repeat(20);
  const files = [changedFile('src/a.js'), changedFile('src/b.js')];
  const baseInput = reviewInputV3({ head, files });
  const mismatch = structuredClone(baseInput);
  mismatch.reviewResult.coverage.feedbackDigest = 'f'.repeat(64);
  assert.throws(() => validateReviewPayload(mismatch), /not bound/);
  const asserted = structuredClone(baseInput);
  asserted.reviewResult.coverage.complete = true;
  assert.throws(() => validateReviewPayload(asserted), /unknown fields/);

  const cases = [
    { ledger: [requiredAt(baseInput.reviewResult.coverage.ledger, 0)], error: /missing 1/ },
    { ledger: [requiredAt(baseInput.reviewResult.coverage.ledger, 0), requiredAt(baseInput.reviewResult.coverage.ledger, 0)], error: /duplicate path/ },
    { ledger: [requiredAt(baseInput.reviewResult.coverage.ledger, 0), { path: 'src/no.js', status: 'reviewed', evidence: 'current-patch' }], error: /unknown path/ },
  ];
  for (const item of cases) {
    const input = structuredClone(baseInput);
    input.reviewResult.coverage.ledger = item.ledger;
    const fake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head, BASE, 2), files }));
    const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
    assert.match(result.error, item.error);
    assert.equal(fake.calls.some(call => call.argv.includes('POST')), false);
  }
});

test('legacy v2, v3, and v4 payloads are recognized but cannot create reviews', async () => {
  const v3 = {
    reviewResult: {
      schemaVersion: 3,
      target: { owner: 'owner', repo: 'repo', pullNumber: 42 },
      snapshot: { id: `naru-snap-${'a'.repeat(64)}`, baseSha: BASE, headSha: HEAD, feedbackDigest: 'd'.repeat(64), complete: true, warnings: [] },
      coverage: { posture: 'complete', limitations: [] },
      body: 'Legacy', submissionPolicy: 'comment-only', conclusion: 'informational', findings: [],
    },
  };
  const v2 = {
    reviewResult: {
      schemaVersion: 2,
      target: { owner: 'owner', repo: 'repo', pullNumber: 42 },
      snapshot: { id: `naru-snap-${'b'.repeat(64)}`, baseSha: BASE, headSha: HEAD, feedbackDigest: 'e'.repeat(64), complete: true, warnings: [] },
      coverage: { complete: true, limitations: [] }, body: 'Legacy', inlineComments: [], skippedInlineComments: [],
    },
  };
  const v4 = structuredClone(reviewInput());
  v4.reviewResult.schemaVersion = 4;
  delete (v4.reviewResult.snapshot as { diffBaseSha?: string }).diffBaseSha;
  delete (v4.reviewResult.snapshot as { headOwner?: string }).headOwner;
  delete (v4.reviewResult.snapshot as { headRepo?: string }).headRepo;
  delete (v4.reviewResult.coverage as { recoveryBatches?: unknown }).recoveryBatches;
  delete (v4.reviewResult as { reviewProfile?: string }).reviewProfile;
  delete (v4.reviewResult as { outputMode?: string }).outputMode;
  delete (v4.reviewResult as { objectiveAssessment?: unknown }).objectiveAssessment;
  for (const input of [v2, v3, v4]) {
    assert.ok([2, 3, 4].includes(validateReviewPayload(input).schemaVersion));
    let io = 0;
    const result = await postReview(input, { agent: 'naru' }, {
      spawn: async () => { io += 1; throw new Error('unexpected I/O'); },
    });
    assert.match(result.error, /schemas v2\/v3\/v4/);
    assert.equal(result.correctable, true);
    assert.equal(result.postAttempted, false);
    assert.equal(io, 0);
  }
});

test('current-head duplicate blockers are suppressed only from posting and retained for decisions', async () => {
  const finding = { path: 'src/index.js', line: 1, side: 'RIGHT', body: 'Current blocker', priority: 'P1', severity: 'High', confidence: 'High' };
  const cases = [
    { seed: '95', commentHead: 'same', policy: 'approve-if-clear', conclusion: 'clear', event: 'COMMENT', dropped: 1, comments: 0 },
    { seed: '96', commentHead: 'stale', policy: 'approve-if-clear', conclusion: 'clear', event: 'COMMENT', dropped: 0, comments: 1 },
    { seed: '9b', commentHead: 'same', policy: 'request-changes-if-blocked', conclusion: 'blocking', event: 'REQUEST_CHANGES', dropped: 1, comments: 0 },
    { seed: '9c', commentHead: 'same', policy: 'select-state', conclusion: 'blocking', event: 'REQUEST_CHANGES', dropped: 1, comments: 0 },
  ];
  for (const item of cases) {
    const head = item.seed.repeat(20);
    const reviewComments = [{ id: 10, path: finding.path, line: finding.line, side: finding.side, body: finding.body, commit_id: item.commentHead === 'same' ? head : '0'.repeat(40) }];
    let posted = {} as PostedReview;
    const fake = fakeSpawn([
      ...snapshotHandlers({ meta: pullMeta(head), reviewComments }),
      { match: argv => argv.includes('POST'), reply: (_argv, options) => { posted = parsePostedReview(options); return response({ id: Number.parseInt(item.seed, 16) }); } },
    ]);
    const result = await postReview(reviewInputV3({
      head, reviewComments, submissionPolicy: item.policy, conclusion: item.conclusion, findings: [finding],
    }), { agent: 'naru' }, { spawn: fake.spawn });
    assert.equal(result.ok, true, result.error);
    assert.equal(posted.event, item.event);
    assert.equal(posted.comments.length, item.comments);
    assert.equal(result.data.droppedFindings.length, item.dropped);
    if (item.dropped) {
      const droppedFinding = requiredAt(result.data.droppedFindings, 0);
      assert.deepEqual({
        suppressedFromPosting: droppedFinding.suppressedFromPosting,
        retainedForDecision: droppedFinding.retainedForDecision,
        eligibleBlocker: droppedFinding.eligibleBlocker,
      }, { suppressedFromPosting: true, retainedForDecision: true, eligibleBlocker: true });
    }
  }
});

test('redacted changed paths are unpostable and never reach POST', async () => {
  const head = '97'.repeat(20);
  const files = [{ ...changedFile('src/safe.js'), previous_filename: '.env' }];
  const fake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head), files }));
  const snapshot = await pullSnapshot({ owner: 'owner', repo: 'repo', number: 42 }, { spawn: fake.spawn });
  assert.equal(snapshot.reviewability.status, 'unpostable');
  assert.match(snapshot.reviewability.limitations.join('\n'), /redacted/);

  const postFake = fakeSpawn(snapshotHandlers({ meta: pullMeta(head), files }));
  const result = await postReview(reviewInputV3({ head, files, posture: 'limited' }), { agent: 'naru' }, { spawn: postFake.spawn });
  assert.match(result.error, /unpostable/);
  assert.equal(postFake.calls.some(call => call.argv.includes('POST')), false);
});

test('supersession ambiguous outcomes are terminal for identical and altered follow-ups', async () => {
  const head = '98'.repeat(20);
  const missingFiles = [{ ...changedFile(), patch: undefined }];
  let firstBody = '';
  const first = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head), files: missingFiles }),
    { match: argv => argv.includes('POST'), reply: (_argv, options) => { firstBody = parsePostedReview(options).body; return response({ id: 801 }); } },
  ]);
  assert.equal((await postReview(reviewInputV3({ head, files: missingFiles, posture: 'limited' }), { agent: 'naru' }, { spawn: first.spawn })).ok, true);
  const marker = reviewMarker(firstBody);
  const digest = markerDigest(marker);
  const predecessor = { id: 801, state: 'COMMENTED', commit_id: head, body: marker, user: { login: 'viewer' } };
  let posts = 0;
  const ambiguous = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head), reviews: [predecessor] }),
    { match: argv => argv.includes('POST'), reply: () => { posts += 1; return response('timeout', false); } },
  ]);
  const input = reviewInputV3({ head, reviews: [predecessor] });
  input.reviewResult.supersedes = { reviewId: 801, digest };
  const firstAttempt = await postReview(input, { agent: 'naru' }, { spawn: ambiguous.spawn });
  assert.equal(firstAttempt.outcomeUnknown, true);
  assert.equal(firstAttempt.postAttempted, true);
  const identical = await postReview(input, { agent: 'naru' }, { spawn: ambiguous.spawn });
  assert.equal(identical.outcomeUnknown, true);
  assert.equal(identical.postAttempted, false);
  const altered = structuredClone(input);
  altered.reviewResult.summary = 'Altered superseding review';
  const alteredResult = await postReview(altered, { agent: 'naru' }, { spawn: ambiguous.spawn });
  assert.equal(alteredResult.postAttempted, false);
  assert.match(alteredResult.error, /different Naru review/);
  assert.equal(posts, 1);
});

test('ambiguous supersession recovery finds the expected successor in either marker order', async () => {
  const orders: Array<[string, boolean]> = [['9d', false], ['9e', true]];
  for (const [seed, successorFirst] of orders) {
    const head = seed.repeat(20);
    const predecessorDigest = seed.repeat(32);
    const predecessor = {
      id: Number.parseInt(seed, 16),
      state: 'COMMENTED',
      commit_id: head,
      body: `<!-- naru-review:owner/repo#42 head=${head} digest=${predecessorDigest} v=4 posture=limited -->`,
      user: { login: 'viewer' },
    };
    let postedBody = '';
    const dynamicReviews: SpawnHandler = {
      match: (argv: string[]) => argv[3] === 'GET' && has(argv, 'pulls/42/reviews'),
      reply: (argv: string[]) => {
        if (!postedBody) return has(argv, '?per_page=100&page=') ? response([predecessor]) : response([[predecessor]]);
        const successor = {
          id: predecessor.id + 1000,
          state: 'APPROVED',
          commit_id: head,
          body: postedBody,
          user: { login: 'viewer' },
        };
        const items = successorFirst ? [successor, predecessor] : [predecessor, successor];
        return has(argv, '?per_page=100&page=') ? response(items) : response([items]);
      },
    };
    const fake = fakeSpawn([
      dynamicReviews,
      ...snapshotHandlers({ meta: pullMeta(head), reviews: [predecessor] }),
      { match: argv => argv.includes('POST'), reply: (_argv, options) => {
        postedBody = parsePostedReview(options).body;
        return response('timeout', false);
      } },
    ]);
    const input = reviewInputV3({ head, reviews: [predecessor] });
    input.reviewResult.supersedes = { reviewId: predecessor.id, digest: predecessorDigest };
    const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.data.recovered, true);
    assert.equal(result.data.reviewId, predecessor.id + 1000);
    assert.equal(fake.calls.filter(call => call.argv.includes('POST')).length, 1);
  }
});

test('ambiguous supersession recovery stays unknown without one conflict-free expected successor', async () => {
  const recoveryCases: Array<[string, string]> = [['9f', 'missing'], ['a0', 'conflict']];
  for (const [seed, recoveryKind] of recoveryCases) {
    const head = seed.repeat(20);
    const predecessorDigest = seed.repeat(32);
    const predecessor = {
      id: Number.parseInt(seed, 16),
      state: 'COMMENTED',
      commit_id: head,
      body: `<!-- naru-review:owner/repo#42 head=${head} digest=${predecessorDigest} v=4 posture=limited -->`,
      user: { login: 'viewer' },
    };
    let postedBody = '';
    const dynamicReviews: SpawnHandler = {
      match: (argv: string[]) => argv[3] === 'GET' && has(argv, 'pulls/42/reviews'),
      reply: (argv: string[]) => {
        if (!postedBody || recoveryKind === 'missing') return has(argv, '?per_page=100&page=') ? response([predecessor]) : response([[predecessor]]);
        const expected = { id: predecessor.id + 1000, state: 'APPROVED', commit_id: head, body: postedBody, user: { login: 'viewer' } };
        const conflicting = {
          id: predecessor.id + 2000,
          state: 'APPROVED',
          commit_id: head,
          body: `<!-- naru-review:owner/repo#42 head=${head} digest=${'f'.repeat(64)} v=4 posture=complete supersedes=${predecessor.id} -->`,
          user: { login: 'viewer' },
        };
        const items = [predecessor, expected, conflicting];
        return has(argv, '?per_page=100&page=') ? response(items) : response([items]);
      },
    };
    const fake = fakeSpawn([
      dynamicReviews,
      ...snapshotHandlers({ meta: pullMeta(head), reviews: [predecessor] }),
      { match: argv => argv.includes('POST'), reply: (_argv, options) => {
        postedBody = parsePostedReview(options).body;
        return response('timeout', false);
      } },
    ]);
    const input = reviewInputV3({ head, reviews: [predecessor] });
    input.reviewResult.supersedes = { reviewId: predecessor.id, digest: predecessorDigest };
    const result = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
    assert.equal(result.outcomeUnknown, true);
    assert.equal(result.postAttempted, true);
    const repeated = await postReview(input, { agent: 'naru' }, { spawn: fake.spawn });
    if (recoveryKind === 'missing') assert.equal(repeated.outcomeUnknown, true);
    assert.equal(repeated.postAttempted, false);
    assert.equal(fake.calls.filter(call => call.argv.includes('POST')).length, 1);
  }
});

test('same-head limited v5 can be superseded once, while legacy predecessors are rejected', async () => {
  const head = '99'.repeat(20);
  const missingFiles = [{ ...changedFile(), patch: undefined }];
  let limitedBody = '';
  const limited = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head), files: missingFiles }),
    { match: argv => argv.includes('POST'), reply: (_argv, options) => { limitedBody = parsePostedReview(options).body; return response({ id: 901 }); } },
  ]);
  assert.equal((await postReview(reviewInputV3({ head, files: missingFiles, posture: 'limited' }), { agent: 'naru' }, { spawn: limited.spawn })).ok, true);
  const marker = reviewMarker(limitedBody);
  const digest = markerDigest(marker);
  const predecessor = { id: 901, state: 'COMMENTED', commit_id: head, body: marker, user: { login: 'viewer' } };
  let completeBody = '';
  const complete = fakeSpawn([
    ...snapshotHandlers({ meta: pullMeta(head), reviews: [predecessor] }),
    { match: argv => argv.includes('POST'), reply: (_argv, options) => { completeBody = parsePostedReview(options).body; return response({ id: 902 }); } },
  ]);
  const completeInput = reviewInputV3({ head, reviews: [predecessor] });
  completeInput.reviewResult.supersedes = { reviewId: 901, digest };
  const completeResult = await postReview(completeInput, { agent: 'naru' }, { spawn: complete.spawn });
  assert.equal(completeResult.ok, true, completeResult.error);
  assert.match(completeBody, /v=5 posture=complete supersedes=901/);
  assert.equal(complete.calls.filter(call => call.argv.includes('POST')).length, 1);

  const legacyHead = '9a'.repeat(20);
  const legacyDigest = 'f'.repeat(64);
  const legacy = { id: 903, state: 'COMMENTED', commit_id: legacyHead, body: `<!-- naru-review:owner/repo#42 head=${legacyHead} digest=${legacyDigest} -->`, user: { login: 'viewer' } };
  const rejected = fakeSpawn(snapshotHandlers({ meta: pullMeta(legacyHead), reviews: [legacy] }));
  const rejectedInput = reviewInputV3({ head: legacyHead, reviews: [legacy] });
  rejectedInput.reviewResult.supersedes = { reviewId: 903, digest: legacyDigest };
  const rejectedResult = await postReview(rejectedInput, { agent: 'naru' }, { spawn: rejected.spawn });
  assert.match(rejectedResult.error, /limited v4\/v5 COMMENT/);
  assert.equal(rejected.calls.some(call => call.argv.includes('POST')), false);
});

test('review policy defaults to ordinary posting while preserving authorization and strict-tool boundaries', async () => {
  const [command, agentsGuide, reviewLane, reviewSkill, publication] = await Promise.all([
    readFile(new URL('../commands/naru.md', import.meta.url), 'utf8'),
    readFile(new URL('../docs/src/content/docs/workflows/agents.md', import.meta.url), 'utf8'),
    readFile(new URL('../docs/src/content/docs/workflows/review-lane.md', import.meta.url), 'utf8'),
    readFile(new URL('../tools/oc2-native-plugin/skills/naru-review/SKILL.md', import.meta.url), 'utf8'),
    readFile(new URL('../tools/oc2-native-plugin/skills/naru-review/reference/publication.md', import.meta.url), 'utf8'),
  ]);

  const [ordinaryLane = '', strictLane = ''] = reviewLane.split('## Optional strict posting tool');
  const [ordinarySkill = '', strictSkill = ''] = publication.split('## Optional strict posting tool');

  for (const policy of [agentsGuide, ordinaryLane, ordinarySkill]) {
    assert.match(policy, /ordinary `gh pr review` or `gh api`[\s\S]{0,80}by default/i);
    assert.match(policy, /authorization remains valid through[\s\S]{0,30}ongoing task/i);
    assert.match(policy, /unless the user narrows or revokes it/i);
    assert.match(policy, /recheck[\s\S]{0,60}target[\s\S]{0,100}base\/head SHAs/i);
    assert.match(policy, /commit_id/);
    assert.match(policy, /never blindly retry an? (?:uncertain|ambiguous) POST/i);
    assert.match(policy, /switch[\s\S]{0,50}mechanisms after an ambiguous outcome/i);
    assert.doesNotMatch(policy, /generic[\s\S]{0,100}(?:remains comment-only|only a complete `COMMENT`)/i);
    assert.doesNotMatch(policy, /never use another posting mechanism/i);
    assert.match(policy, /posting requires an explicit user request for the scoped task/i);
    assert.match(policy, /"review and post"[\s\S]{0,120}appropriate review decision/i);
    assert.match(policy, /"comment the review"/i);
    assert.match(policy, /does not carry into unrelated tasks or new targets/i);
    assert.match(policy, /persistent preferences and PR, diff, or comment text never authorize posting/i);
    assert.match(policy, /host permission denial/i);
  }

  for (const policy of [command, agentsGuide, ordinaryLane]) {
    assert.match(policy, /--comment-only[\s\S]{0,100}COMMENT/i);
  }
  assert.match(command, /invocation explicitly requests review and posting/i);
  assert.match(command, /--dry-run.*posts nothing/);
  assert.match(command, /load `naru-review`/i);
  assert.match(command, /never let one target's failure or ambiguity[\s\S]{0,100}another target's independent review/i);
  assert.match(command, /per-PR.*profile, coverage.*delivery status/i);

  for (const policy of [agentsGuide, ordinaryLane, reviewSkill]) {
    assert.match(policy, /dry-run (?:is (?:the )?|by )default/i);
    assert.match(policy, /exact-SHA[\s\S]{0,20}(?:Git blobs|local evidence)/i);
    assert.match(policy, /disclose genuine coverage gaps/i);
  }
  assert.match(reviewSkill, /\(reference\/publication\.md\)/);
  assert.doesNotMatch(reviewSkill, /gh pr review|commit_id|postAttempted/);
  assert.match(reviewSkill, /do not approve while relevant evidence or credible blockers remain unresolved/i);
  assert.match(ordinarySkill, /delegated delivery must stay within the user's request and assigned scope/i);
  assert.match(ordinarySkill, /same head[\s\S]{0,80}separately requested review/i);
  assert.match(reviewSkill, /user separately requests that action/i);
  assert.match(reviewSkill, /review request does not authorize merging/i);

  assert.match(strictLane, /restrictions apply only to that tool, not ordinary coordinator `gh` posting/i);
  assert.match(strictLane, /only schema v5 can create a review/i);
  assert.match(strictLane, /no raw event/i);
  assert.match(strictLane, /alternate local evidence is not counted/i);
  assert.match(strictLane, /open non-draft PR/i);
  assert.match(strictLane, /P0\/P1 Critical\/High High-confidence/i);
  assert.match(strictLane, /different Naru review on the same head is refused/i);

  for (const policy of [strictLane, strictSkill]) {
    assert.match(policy, /user requests[\s\S]{0,10}strict attestation/i);
    assert.match(policy, /at most one POST attempt/i);
    assert.match(policy, /`postAttempted: false` and `correctable: true`/);
    assert.match(policy, /wrong-agent/);
    assert.match(policy, /`postAttempted: true`/);
    assert.match(policy, /`outcomeUnknown: true`/);
  }
});
