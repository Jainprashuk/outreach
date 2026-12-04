const express = require('express');
const multer = require('multer');
const Interview = require('../models/Interview');
const { INTERVIEW_STATUSES } = require('../models/Interview');
const Contact = require('../models/Contact');
const Lead = require('../models/Lead');
const NaukriJob = require('../models/NaukriJob');
const SuggestionDismissal = require('../models/SuggestionDismissal');
const { withdrawFromOutreach } = require('../lib/interviewGuard');

const router = express.Router();

const BASE_FILTER = { deleted: { $ne: true } };

// Buffers are only ever needed by the download endpoint. Every other read
// projects them away so a list of interviews stays a few KB instead of tens of MB.
const NO_BINARIES = { 'cv.data': 0, 'jd.data': 0 };

const normText  = (s) => String(s == null ? '' : s).trim().replace(/\s+/g, ' ');
const normEmail = (e) => String(e || '').trim().toLowerCase();

const DAY_MS = 24 * 60 * 60 * 1000;
const SOURCE_TYPES = ['contact', 'lead', 'job', 'manual'];
// A job you actually sent an application for (same set as routes/naukri.js).
const SENT_STATUSES = ['applied', 'in-review', 'interviewing', 'offer', 'rejected'];
// Job statuses an interview may move to 'interviewing' — never downgrade an offer
// or resurrect a rejection you set yourself.
const PRE_INTERVIEW = ['applied', 'in-review', 'interviewing'];
const FOLLOW_UP_CHOICES = [3, 7, 14];
// Mirrors FOLLOW_UP_DAYS in client/src/lib/interviews.ts — used only for the
// history note when "Followed up" is clicked without picking a number of days.
const DEFAULT_FOLLOW_UP_DAYS = {
  'initial-discussion': 4, assignment: 5, 'asked-to-schedule': 3, scheduled: 3, 'in-process': 5,
};
const suggestionKey = (jobId) => `iv-job:${jobId}`;

// The job site's latest words for this application, newest first.
const latestSiteText = (job) => {
  const tl = (job.naukriTimeline || []).slice().sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
  return (tl[0] && tl[0].value) || '';
};

// Best first guess at the interview stage from what the job site said. Only a
// starting point — the record opens straight after, and you can change it.
const stageFromSiteText = (text) => {
  const t = String(text || '');
  if (/assessment|assignment|test|coding|challenge/i.test(t)) return 'assignment';
  if (/interview/i.test(t)) return 'asked-to-schedule';
  return 'initial-discussion';
};

// Everything we already know about an applied job, as Interview fields. The
// person is the recruiter the platform showed (if any) — otherwise a stand-in
// name, since the person who calls is usually not known in advance.
const seedFromJob = (job) => {
  const r = (job.recruiters || []).find(x => x && x.name) || (job.recruiters || []).find(x => x && x.email) || null;
  const company = normText(job.company);
  return {
    name: normText(r && r.name) || `${company || 'Company'} recruiter`,
    email: normEmail(r && r.email),
    company,
    role: normText(job.title),
    notes: job.url ? `Job posting: ${job.url}` : '',
  };
};

// CVs are documents. JDs arrive however HR felt like sending them — a PDF, a
// Word file, a pasted-and-saved text file, or a screenshot of a job board.
const CV_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);
const JD_TYPES = new Set([...CV_TYPES, 'text/plain', 'image/png', 'image/jpeg', 'image/webp']);

const uploadFor = (kind) => multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = kind === 'cv' ? CV_TYPES : JD_TYPES;
    if (!allowed.has(file.mimetype)) {
      return cb(new Error(kind === 'cv'
        ? 'CV must be a PDF or Word document.'
        : 'Job description must be a PDF, Word document, text file or image.'));
    }
    cb(null, true);
  },
});

// Fields the client may set. `status` is handled separately so every change goes
// through the history push; the rest are plain overwrites.
const EDITABLE = [
  'name', 'email', 'phone', 'company', 'role',
  'interviewAt', 'round', 'mode', 'meetingLink',
  'expectedCtc', 'offeredCtc', 'noticePeriod', 'location', 'workMode',
  'notes', 'rejectionReason', 'remindAt',
];

const pickPatch = (src) => {
  const patch = {};
  for (const key of EDITABLE) {
    if (src[key] === undefined) continue;
    if (key === 'interviewAt' || key === 'remindAt') {
      // '' clears the date; anything unparseable is rejected rather than stored
      // as Invalid Date, which would silently break the reminders.
      if (!src[key]) { patch[key] = null; continue; }
      const d = new Date(src[key]);
      if (Number.isNaN(d.getTime())) throw new Error(`${key} is not a valid date`);
      patch[key] = d;
      continue;
    }
    if (key === 'email') { patch[key] = normEmail(src[key]); continue; }
    patch[key] = normText(src[key]);
  }
  return patch;
};

// GET /api/interviews — everything, soonest interview first. Small collection by
// nature (these are people who actually called you back), so no pagination.
router.get('/', async (req, res) => {
  try {
    const rows = await Interview.find({ userId: req.userId, ...BASE_FILTER }, NO_BINARIES)
      .sort({ interviewAt: 1, lastActivityAt: -1 });
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/interviews — flag a contact/lead as "they called me". Details are
// seeded from the source row but stored here; the source is never written to.
router.post('/', async (req, res) => {
  try {
    const body = req.body || {};
    const sourceType = SOURCE_TYPES.includes(body.sourceType) ? body.sourceType : 'manual';
    const sourceId = sourceType === 'manual' ? null : (body.sourceId ? String(body.sourceId) : null);

    if (sourceType !== 'manual' && !sourceId) {
      return res.status(400).json({ error: `sourceId is required when sourceType is "${sourceType}"` });
    }

    // One live interview per source row. Re-flagging the same person should open
    // the record they already have, not fork a second history.
    if (sourceId) {
      const existing = await Interview.findOne({ userId: req.userId, sourceType, sourceId, ...BASE_FILTER }, NO_BINARIES);
      if (existing) {
        return res.status(409).json({ error: 'This person is already being tracked in Interviews', interview: existing });
      }
    }

    // Seed from the source so the form opens pre-filled. Anything the client
    // sent explicitly wins, because the move dialog lets you correct it first.
    let seed = {};
    let job = null;
    if (sourceType === 'contact' && sourceId) {
      const c = await Contact.findOne({ _id: sourceId, userId: req.userId }).lean();
      if (!c) return res.status(404).json({ error: 'Contact not found' });
      seed = { name: c.name, email: c.email, company: c.company, role: c.role };
    } else if (sourceType === 'lead' && sourceId) {
      const l = await Lead.findOne({ _id: sourceId, userId: req.userId }).lean();
      if (!l) return res.status(404).json({ error: 'Lead not found' });
      seed = { name: l.authorName, email: l.email || '', company: l.company, role: l.role };
    } else if (sourceType === 'job' && sourceId) {
      job = await NaukriJob.findOne({ _id: sourceId, userId: req.userId },
        { title: 1, company: 1, url: 1, platform: 1, recruiters: 1, naukriTimeline: 1, applyStatus: 1 }).lean();
      if (!job) return res.status(404).json({ error: 'Job not found' });
      seed = seedFromJob(job);
    }

    const patch = pickPatch(body);
    const name = normText(patch.name || seed.name);
    if (!name) return res.status(400).json({ error: 'A name is required' });

    const status = INTERVIEW_STATUSES.includes(body.status) ? body.status
      : job ? stageFromSiteText(latestSiteText(job)) : 'initial-discussion';
    const now = new Date();
    const defaultNote = job
      ? `Moved from ${job.platform || 'naukri'} job${latestSiteText(job) ? ` — site said "${normText(latestSiteText(job)).slice(0, 80)}"` : ''}`
      : 'Moved to interviews';

    const doc = await Interview.create({
      userId: req.userId,
      ...seed,
      ...patch,
      name,
      email: patch.email !== undefined ? patch.email : normEmail(seed.email),
      sourceType,
      sourceId,
      status,
      lastActivityAt: now,
      statusHistory: [{ status, changedAt: now, note: normText(body.note) || defaultNote }],
    });

    // The job's own funnel follows: it's an interview now.
    if (job && PRE_INTERVIEW.includes(job.applyStatus)) {
      await NaukriJob.updateOne({ _id: job._id, userId: req.userId }, { $set: { applyStatus: 'interviewing' } });
    }

    // Outreach stops here. Anything already queued for this person is retired
    // now; the Inngest workers re-check the pipeline at send time too, so a job
    // that is mid-flight right this second is still safe.
    const withdrawn = await withdrawFromOutreach(req.userId, {
      contactId: sourceType === 'contact' ? sourceId : null,
      email: doc.email,
    });

    // Re-read without the (empty) binaries so the response shape matches GET.
    const created = await Interview.findOne({ _id: doc._id, userId: req.userId }, NO_BINARIES);
    res.status(201).json({ ...created.toJSON(), withdrawnFromOutreach: withdrawn });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// PATCH /api/interviews/:id — edit fields and/or move the status on. A status
// change pushes history; every change bumps lastActivityAt, which is what the
// 3-day stale sweep watches.
router.patch('/:id', async (req, res) => {
  try {
    const body = req.body || {};
    const prev = await Interview.findOne({ _id: req.params.id, userId: req.userId, ...BASE_FILTER }, NO_BINARIES);
    if (!prev) return res.status(404).json({ error: 'Interview not found' });

    const patch = pickPatch(body);
    const statusChanged = body.status !== undefined && body.status !== prev.status;

    if (body.status !== undefined && !INTERVIEW_STATUSES.includes(body.status)) {
      return res.status(400).json({ error: `Unknown status "${body.status}"` });
    }
    if (Object.keys(patch).length === 0 && !statusChanged) {
      return res.status(400).json({ error: 'No updatable fields provided' });
    }
    if (patch.name !== undefined && !patch.name) {
      return res.status(400).json({ error: 'A name is required' });
    }

    const now = new Date();
    const op = { $set: { ...patch, lastActivityAt: now } };

    if (statusChanged) {
      op.$set.status = body.status;
      // A new stage has its own follow-up default — unless this same request
      // picked a date explicitly.
      if (patch.remindAt === undefined) op.$set.remindAt = null;
      // The reason is captured on the same request that sets 'rejected', so the
      // note on the history entry explains the move rather than repeating it.
      const reason = body.rejectionReason !== undefined
        ? normText(body.rejectionReason) : prev.rejectionReason;
      if (body.status === 'rejected') op.$set.rejectionReason = reason;
      op.$push = {
        statusHistory: {
          status: body.status,
          changedAt: now,
          note: normText(body.note) || (body.status === 'rejected' && reason ? reason : 'Manual update'),
        },
      };
    }

    const updated = await Interview.findOneAndUpdate({ _id: req.params.id, userId: req.userId }, op, {
      returnDocument: 'after', projection: NO_BINARIES,
    });

    // A job-sourced interview carries its verdict back to the job's funnel.
    if (statusChanged && prev.sourceType === 'job' && prev.sourceId) {
      const jobStatus = body.status === 'selected' ? 'offer' : body.status === 'rejected' ? 'rejected' : 'interviewing';
      await NaukriJob.updateOne(
        { _id: prev.sourceId, userId: req.userId, applyStatus: { $in: SENT_STATUSES } },
        { $set: { applyStatus: jobStatus } },
      ).catch(err => console.error('interview → job sync failed:', err.message));
    }
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// GET /api/interviews/suggestions — applied jobs where the job site says a
// recruiter shortlisted or contacted you in the last 30 days, not yet tracked
// and not dismissed. Never auto-created: site wording is too loose for that.
router.get('/suggestions', async (req, res) => {
  try {
    const since = new Date(Date.now() - 30 * DAY_MS);
    const [jobs, tracked, dismissed] = await Promise.all([
      NaukriJob.find(
        { userId: req.userId, applyStatus: { $in: SENT_STATUSES.filter(s => s !== 'rejected' && s !== 'offer') },
          naukriStage: { $in: ['shortlisted', 'contacted'] }, naukriStageAt: { $gte: since } },
        { title: 1, company: 1, platform: 1, url: 1, naukriStage: 1, naukriStageAt: 1, naukriTimeline: 1 },
      ).sort({ naukriStageAt: -1 }).limit(100).lean(),
      Interview.find({ userId: req.userId, sourceType: 'job', ...BASE_FILTER }, { sourceId: 1 }).lean(),
      SuggestionDismissal.find({ userId: req.userId, key: /^iv-job:/, until: { $gt: new Date() } }, { key: 1 }).lean(),
    ]);
    const skip = new Set([
      ...tracked.map(t => suggestionKey(t.sourceId)),
      ...dismissed.map(d => d.key),
    ]);
    res.json(jobs.filter(j => !skip.has(suggestionKey(j._id))).map(j => ({
      jobId: String(j._id),
      title: j.title || '',
      company: j.company || '',
      platform: j.platform || 'naukri',
      url: j.url || '',
      stage: j.naukriStage,
      stageAt: j.naukriStageAt,
      siteText: latestSiteText(j),
    })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/interviews/suggestions/:jobId/dismiss — "Not an interview". Hidden
// for good (10 years); the job itself is untouched.
router.post('/suggestions/:jobId/dismiss', async (req, res) => {
  try {
    const key = suggestionKey(String(req.params.jobId));
    const until = new Date(Date.now() + 3650 * DAY_MS);
    await SuggestionDismissal.updateOne(
      { userId: req.userId, key },
      { $set: { until }, $setOnInsert: { userId: req.userId, key } },
      { upsert: true },
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/interviews/:id/followed-up — "I chased this one, stop nagging me."
// Bumps the clock without pretending the status moved.
router.post('/:id/followed-up', async (req, res) => {
  try {
    const body = req.body || {};
    const now = new Date();
    const days = FOLLOW_UP_CHOICES.includes(Number(body.days)) ? Number(body.days) : null;
    const current = await Interview.findOne({ _id: req.params.id, userId: req.userId, ...BASE_FILTER }, { status: 1 }).lean();
    if (!current) return res.status(404).json({ error: 'Interview not found' });
    const nextIn = days || DEFAULT_FOLLOW_UP_DAYS[current.status] || 3;
    const updated = await Interview.findOneAndUpdate(
      { _id: req.params.id, userId: req.userId, ...BASE_FILTER },
      {
        // No days picked → remindAt null, so the stage default (counted from
        // lastActivityAt = now) applies.
        $set: { lastActivityAt: now, remindAt: days ? new Date(now.getTime() + days * DAY_MS) : null },
        $push: { statusHistory: { status: 'followed-up', changedAt: now, note: normText(body.note) || `Followed up · next reminder in ${nextIn}d` } },
      },
      { returnDocument: 'after', projection: NO_BINARIES },
    );
    if (!updated) return res.status(404).json({ error: 'Interview not found' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const isKind = (k) => k === 'cv' || k === 'jd';

// POST /api/interviews/:id/file/:kind — upload (or replace) the CV or the JD.
router.post('/:id/file/:kind', (req, res) => {
  const { kind } = req.params;
  if (!isKind(kind)) return res.status(400).json({ error: 'File kind must be "cv" or "jd"' });

  uploadFor(kind).single('file')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    try {
      const now = new Date();
      const updated = await Interview.findOneAndUpdate(
        { _id: req.params.id, userId: req.userId, ...BASE_FILTER },
        {
          $set: {
            [kind]: {
              filename: req.file.originalname,
              contentType: req.file.mimetype,
              data: req.file.buffer,
              size: req.file.size,
              uploadedAt: now,
            },
            lastActivityAt: now,
          },
        },
        { returnDocument: 'after', projection: NO_BINARIES },
      );
      if (!updated) return res.status(404).json({ error: 'Interview not found' });
      res.status(201).json(updated);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });
});

// GET /api/interviews/:id/file/:kind — stream the stored binary back.
router.get('/:id/file/:kind', async (req, res) => {
  const { kind } = req.params;
  if (!isKind(kind)) return res.status(400).json({ error: 'File kind must be "cv" or "jd"' });
  try {
    // Only the file being downloaded — CV and JD can each be several MB.
    const doc = await Interview.findOne({ _id: req.params.id, userId: req.userId, ...BASE_FILTER }, { [kind]: 1 });
    if (!doc) return res.status(404).json({ error: 'Interview not found' });
    const file = doc[kind];
    if (!file || !file.data) return res.status(404).json({ error: `No ${kind.toUpperCase()} uploaded` });
    res.set('Content-Type', file.contentType);
    res.set('Content-Disposition', `attachment; filename="${String(file.filename).replace(/"/g, '')}"`);
    res.send(file.data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/interviews/:id/file/:kind
router.delete('/:id/file/:kind', async (req, res) => {
  const { kind } = req.params;
  if (!isKind(kind)) return res.status(400).json({ error: 'File kind must be "cv" or "jd"' });
  try {
    const updated = await Interview.findOneAndUpdate(
      { _id: req.params.id, userId: req.userId, ...BASE_FILTER },
      { $set: { [kind]: null, lastActivityAt: new Date() } },
      { returnDocument: 'after', projection: NO_BINARIES },
    );
    if (!updated) return res.status(404).json({ error: 'Interview not found' });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/interviews/:id — soft delete, matching Contact and Lead.
router.delete('/:id', async (req, res) => {
  try {
    const doc = await Interview.findOneAndUpdate(
      { _id: req.params.id, userId: req.userId },
      { $set: { deleted: true, deletedAt: new Date() } },
      { returnDocument: 'after', projection: NO_BINARIES },
    );
    if (!doc) return res.status(404).json({ error: 'Interview not found' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
