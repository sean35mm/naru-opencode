import {
    pullFeedbackPage, pullFilesAtHead, pullManifest,
    type FeedbackKind, type FileEvidenceSummary, type GitHubOptions, type NormalizedCommentItem, type PullTarget,
} from './github.mjs';
import type { CoverageV5, ReviewSnapshotV5 } from './review.mjs';
import { isSafeRelativePath, stripSecrets } from './validate.mjs';

const MAX_EVIDENCE_BYTES = 100 * 1024;
const BATCH_SIZE = 100;

type EvidenceFile = Pick<FileEvidenceSummary, 'status' | 'patch' | 'recoveredContent'> & {
    path: string; previousPath: string | undefined;
};

function encodeEvidence(value: unknown): string {
    const json = JSON.stringify(value, (_, item: unknown) => {
        if (typeof item === 'string' && stripSecrets(item) !== item)
            throw new Error('review evidence requires redaction');
        return item;
    });
    if (Buffer.byteLength(json) > MAX_EVIDENCE_BYTES)
        throw new Error('review evidence exceeds 100 KiB');
    return json;
}

export async function collectReviewEvidence(
    job: PullTarget & { headSha: string; baseSha: string }, options: GitHubOptions = {},
): Promise<{ target: PullTarget; snapshot: ReviewSnapshotV5; coverage: CoverageV5; author: string; evidence: string }> {
    const manifest = await pullManifest(job, options);
    const { owner, repo, number, headSha, baseSha, diffBaseSha, headOwner, headRepo,
        snapshotId, feedbackDigest, evidenceDigest, warnings, pull } = manifest;
    if (owner.toLowerCase() !== job.owner.toLowerCase() || repo.toLowerCase() !== job.repo.toLowerCase()
        || number !== job.number || headSha !== job.headSha || baseSha !== job.baseSha)
        throw new Error('review job does not match the current pull request');
    if (pull.state !== 'open' || pull.draft !== false)
        throw new Error('automated review requires an open, non-draft pull request');
    if (manifest.reviewability.status !== 'manifest' || !pull.objectiveText.complete || !pull.title.trim()
        || !pull.author?.trim() || !manifest.files.length)
        throw new Error('review manifest is incomplete, redacted, or empty');

    const target = { owner, repo, number };
    const snapshot = { id: snapshotId, headSha, baseSha, diffBaseSha, headOwner, headRepo, feedbackDigest, evidenceDigest, warnings };
    const coverage: CoverageV5 = {
        ledger: [], fileBatches: [], recoveryBatches: [], feedbackPages: [], feedbackAcknowledged: true, feedbackDigest,
    };
    const files = manifest.files.map<EvidenceFile>(({ path, previousPath, status }) => {
        if (!isSafeRelativePath(path)) throw new Error('unsafe review path');
        return { path, previousPath: previousPath ?? undefined, status };
    });
    if (new Set(files.map(file => file.path)).size !== files.length)
        throw new Error('duplicate review path');
    const feedback: Record<FeedbackKind, NormalizedCommentItem[]> = { reviews: [], 'review-comments': [], 'issue-comments': [] };
    const input = { objective: { title: pull.title, body: pull.body }, files, feedback };
    let evidence = encodeEvidence(input);
    for (let start = 0; start < files.length; start += BATCH_SIZE) {
        const chunk = files.slice(start, start + BATCH_SIZE);
        const paths = chunk.map(file => file.path);
        const batch = await pullFilesAtHead({ ...manifest, paths }, options);
        coverage.fileBatches.push({ paths, batchDigest: batch.batchDigest });
        coverage.recoveryBatches.push({ paths, recoveryBatchDigest: batch.recoveryBatchDigest });
        for (const [index, entry] of chunk.entries()) {
            const file = batch.files[index];
            if (!file || file.filename !== entry.path || file.patchRedacted)
                throw new Error('review batch does not match manifest paths');
            if (file.patchEvidence.status === 'complete' && !file.patchTruncated && file.patch) {
                entry.patch = file.patch;
                coverage.ledger.push({ path: entry.path, status: 'reviewed', evidence: 'current-patch' });
            } else if (file.recoveryEvidence?.status === 'complete' && file.recoveredContent) {
                entry.recoveredContent = file.recoveredContent;
                coverage.ledger.push({ path: entry.path, status: 'reviewed', evidence: 'recovered-patch' });
            } else {
                throw new Error('incomplete review file evidence');
            }
        }
        evidence = encodeEvidence(input);
    }
    for (const kind of Object.keys(feedback) as FeedbackKind[]) {
        for (let page = 1; page <= manifest.feedback[kind].pages; page++) {
            const { items, pageDigest } = await pullFeedbackPage({ ...manifest, kind, page }, options);
            if (items.some(item => item.state?.toUpperCase() === 'PENDING'))
                throw new Error('Pending review drafts must stay private; finish or discard the draft before review');
            if (items.some(item => item.path !== undefined && !isSafeRelativePath(item.path)))
                throw new Error('unsafe feedback path');
            feedback[kind].push(...items);
            coverage.feedbackPages.push({ kind, page, pageDigest });
            evidence = encodeEvidence(input);
        }
        if (feedback[kind].length !== manifest.feedback[kind].items)
            throw new Error('incomplete review feedback');
    }
    if (JSON.stringify(await pullManifest(target, options)) !== JSON.stringify(manifest))
        throw new Error('review manifest changed during evidence collection');
    return { target, snapshot, coverage, author: pull.author, evidence };
}
